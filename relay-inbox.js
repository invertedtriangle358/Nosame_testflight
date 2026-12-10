import { CONFIG } from "./config.js";

const encoder = new TextEncoder();

export class RelayInbox {
    constructor(onFrame, now = () => performance.now()) {
        this.onFrame = onFrame;
        this.now = now;
        this.relays = new WeakMap();
        this.ready = new Map();
        this.eventCount = 0;
        this.eventBytes = 0;
        this.controlCount = 0;
        this.timer = null;
    }

    receive(data, socket) {
        if (typeof data !== "string" || data.length > CONFIG.MAX_RELAY_MESSAGE_BYTES) return;
        const command = /^\s*\[\s*"(OK|EOSE|CLOSED)"/.exec(data.slice(0, 128))?.[1];
        const control = command !== undefined;
        const limit = control ? CONFIG.MAX_RELAY_CONTROL_BYTES : CONFIG.MAX_RELAY_MESSAGE_BYTES;
        if (data.length > limit) return;

        let relay = this.relays.get(socket);
        if (!relay) {
            relay = { frames: [], events: 0, bytes: 0, controls: 0, buckets: {} };
            this.relays.set(socket, relay);
        }
        if (!this._takeToken(relay, control)) return;

        const bytes = encoder.encode(data).byteLength;
        if (bytes > limit) return;

        if (command === "OK") {
            this.onFrame(data, socket);
            return;
        }
        if (control) {
            if (relay.controls >= CONFIG.MAX_RELAY_QUEUED_CONTROLS ||
                this.controlCount >= CONFIG.MAX_QUEUED_RELAY_CONTROLS) return;
            relay.controls += 1;
            this.controlCount += 1;
        } else {
            if (relay.events >= CONFIG.MAX_RELAY_QUEUED_EVENTS ||
                this.eventCount >= CONFIG.MAX_QUEUED_RELAY_EVENTS ||
                relay.bytes + bytes > CONFIG.MAX_RELAY_QUEUED_EVENT_BYTES ||
                this.eventBytes + bytes > CONFIG.MAX_QUEUED_RELAY_EVENT_BYTES) return;
            relay.events += 1;
            relay.bytes += bytes;
            this.eventCount += 1;
            this.eventBytes += bytes;
        }

        // EOSE and CLOSED stay behind the EVENTs already received on this socket.
        relay.frames.push({ data, bytes, control });
        this.ready.set(socket, relay);
        this._schedule();
    }

    _takeToken(relay, control) {
        const key = control ? "control" : "event";
        const capacity = control ? CONFIG.RELAY_CONTROL_BURST : CONFIG.RELAY_EVENT_BURST;
        const rate = control ? CONFIG.RELAY_CONTROL_RATE : CONFIG.RELAY_EVENT_RATE;
        const now = this.now();
        const bucket = relay.buckets[key] ??= { time: now, tokens: capacity };
        bucket.tokens = Math.min(capacity, bucket.tokens + (now - bucket.time) * rate / 1000);
        bucket.time = now;
        if (bucket.tokens < 1) return false;
        bucket.tokens -= 1;
        return true;
    }

    _schedule() {
        if (this.timer !== null || this.ready.size === 0) return;
        this.timer = setTimeout(() => this.drain(), CONFIG.RECEIVE_BATCH_INTERVAL_MS);
    }

    drain() {
        clearTimeout(this.timer);
        this.timer = null;
        const deadline = this.now() + CONFIG.RECEIVE_BATCH_BUDGET_MS;
        for (let count = 0; count < CONFIG.RECEIVE_BATCH_SIZE && this.ready.size; count += 1) {
            const [socket, relay] = this.ready.entries().next().value;
            this.ready.delete(socket);
            const frame = relay.frames.shift();
            if (relay.frames.length) this.ready.set(socket, relay);
            if (frame.control) {
                relay.controls -= 1;
                this.controlCount -= 1;
            } else {
                relay.events -= 1;
                relay.bytes -= frame.bytes;
                this.eventCount -= 1;
                this.eventBytes -= frame.bytes;
            }
            this.onFrame(frame.data, socket);
            if (this.now() >= deadline) break;
        }
        this._schedule();
    }

    drop(socket) {
        const relay = this.ready.get(socket);
        if (relay) {
            this.eventCount -= relay.events;
            this.eventBytes -= relay.bytes;
            this.controlCount -= relay.controls;
            this.ready.delete(socket);
        }
        this.relays.delete(socket);
        if (!this.ready.size) {
            clearTimeout(this.timer);
            this.timer = null;
        }
    }

    clear() {
        for (const socket of this.ready.keys()) this.drop(socket);
        this.relays = new WeakMap();
    }
}
