import { CONFIG } from "./config.js";
import { EventReference } from "./event-reference.js";
import { verifyEvent } from "nostr-tools/pure";

const encoder = new TextEncoder();
const hex64 = /^[0-9a-f]{64}$/;
const hex128 = /^[0-9a-f]{128}$/;

export class EventValidator {
    constructor(storage, { now = Date.now } = {}) {
        this.storage = storage;
        this.now = now;
        this.verifiedEvents = new Map();
    }

    isKindValid(kind) {
        return Number.isInteger(kind) && kind >= 0 && kind <= 65535;
    }

    isContentSizeAllowed(content, limit = CONFIG.MAX_EVENT_CONTENT_BYTES) {
        return typeof content === "string" && content.length <= limit &&
            encoder.encode(content).byteLength <= limit;
    }

    isEventContentSizeAllowed(event) {
        const limit = event?.kind === 0
            ? CONFIG.MAX_METADATA_CONTENT_BYTES
            : CONFIG.MAX_EVENT_CONTENT_BYTES;

        return this.isContentSizeAllowed(event?.content, limit);
    }

    isUnsignedEventValid(event) {
        if (!event || typeof event !== "object" || Array.isArray(event) ||
            typeof event.pubkey !== "string" || !hex64.test(event.pubkey) ||
            !this.isKindValid(event.kind) || !Number.isSafeInteger(event.created_at) ||
            event.created_at < 0 ||
            event.created_at > Math.floor(this.now() / 1000) + CONFIG.MAX_FUTURE_EVENT_SECONDS ||
            !this.isEventContentSizeAllowed(event) ||
            !Array.isArray(event.tags) || event.tags.length > CONFIG.MAX_EVENT_TAGS) return false;

        let tagBytes = 0;
        for (const tag of event.tags) {
            if (!Array.isArray(tag) || tag.length > CONFIG.MAX_EVENT_TAG_VALUES) return false;
            for (const value of tag) {
                if (typeof value !== "string" || value.length > CONFIG.MAX_EVENT_TAG_VALUE_BYTES) return false;
                const bytes = encoder.encode(value).byteLength;
                if (bytes > CONFIG.MAX_EVENT_TAG_VALUE_BYTES) return false;
                tagBytes += bytes;
                if (tagBytes > CONFIG.MAX_EVENT_TAG_BYTES) return false;
            }
        }
        return true;
    }

    isEventShapeValid(event) {
        return typeof event?.id === "string" && hex64.test(event.id) &&
            typeof event.sig === "string" && hex128.test(event.sig) &&
            this.isUnsignedEventValid(event);
    }

    isEventAuthentic(event, { shapeChecked = false } = {}) {
        if (!shapeChecked && !this.isEventShapeValid(event)) return false;

        const { id, sig, pubkey, created_at, kind, tags, content } = event;
        const proof = JSON.stringify([sig, pubkey, created_at, kind, tags, content]);
        if (this.verifiedEvents.get(id) === proof) return true;

        // verifyEvent checks both the ID and signature. Use a fresh wire object so no
        // library verification marker from the caller can bypass either check.
        if (!verifyEvent({ id, sig, pubkey, created_at, kind, tags, content })) return false;
        if (proof.length <= CONFIG.MAX_VERIFIED_EVENT_CACHE_CHARS) {
            this.verifiedEvents.set(id, proof);
            if (this.verifiedEvents.size > CONFIG.MAX_VERIFIED_EVENTS) {
                this.verifiedEvents.delete(this.verifiedEvents.keys().next().value);
            }
        }
        return true;
    }

    isContentInvalid(text) {
    if (!text) return false;
    if (!this.isContentSizeAllowed(text)) {
        return true;
    }

    const visibleText =
        EventReference.stripFromText(text);

    if (
        visibleText.length >
        CONFIG.MAX_POST_LENGTH
    ) {
        return true;
    }

    const lower = visibleText.toLowerCase();

    return this.storage
        .getAllNgWords()
        .some((ng) =>
            lower.includes(ng.toLowerCase())
        );
}

    isPubkeyBlocked(pubkey) {
        if (!pubkey) return false;
        return this.storage.getBlockedPubkeys().includes(pubkey.toLowerCase());
    }

    isContentWarning(event) {
        const tags = Array.isArray(event?.tags) ? event.tags : [];
        const hasContentWarningTag = tags.some((tag) =>
            Array.isArray(tag) &&
            tag.some((value) => String(value ?? "").toLowerCase() === "content-warning")
        );
        const hasNsfwTag = tags.some((tag) =>
            Array.isArray(tag) &&
            tag.some((value) => String(value ?? "").toLowerCase() === "nsfw")
        );
        const hasNsfwText = /(^|\s)#nsfw(\s|$)/i.test(String(event?.content ?? ""));

        return hasContentWarningTag || hasNsfwTag || hasNsfwText;
    }
}
