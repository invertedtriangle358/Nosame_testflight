import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { finalizeEvent, getPublicKey } from "nostr-tools/pure";
import { CONFIG } from "../config.js";
import { NostrClient } from "../nostr-client.js";
import { StorageManager, ProfileStore, normalizeProfilePictureUrl } from "../nostr-stores.js";
import { EventValidator } from "../nostr-validator.js";
import { RelayInbox } from "../relay-inbox.js";
import { UIManager } from "../ui.js";

const NOW = 1_800_000_000_000;
const timestamp = NOW / 1000;
const now = () => NOW;
const signerKey = Uint8Array.from({ length: 32 }, () => 1);
const otherKey = Uint8Array.from({ length: 32 }, () => 2);
const author = getPublicKey(signerKey);
const testId = (number) => number.toString(16).padStart(64, "0");
const signed = (fields = {}, key = signerKey) => finalizeEvent({
    kind: 1, content: "テスト", tags: [], created_at: timestamp, ...fields,
}, key);
const newStorage = () => {
    const data = new Map();
    return new StorageManager({
        getItem: (key) => data.get(key) ?? null,
        setItem: (key, value) => data.set(key, value),
    });
};

function harness(t, count = 1) {
    const storage = newStorage();
    storage.saveRelays([]);
    const validator = new EventValidator(storage, { now });
    const client = new NostrClient(storage, validator, { now });
    // Keep the cooperative drain's time budget deterministic for direct drains in these tests.
    client.inbox.now = () => 0;
    const sockets = Array.from({ length: count }, (_, index) => ({
        _relayUrl: "wss://test-" + index + ".invalid",
        readyState: WebSocket.OPEN,
        sent: [],
        send(frame) { this.sent.push(JSON.parse(frame)); },
        close() { this.readyState = WebSocket.CLOSED; },
    }));
    client.sockets = sockets;
    t.after(() => client.connect());
    return { storage, client, validator, sockets, socket: sockets[0] };
}

function feed(client, socket, ...frame) {
    client._handleMessage({ data: JSON.stringify(frame) }, socket);
}

const requestId = (socket, prefix) => socket.sent.find(([type, id]) => type === "REQ" && id.startsWith(prefix))?.[1];

test("V-01 V-02 actual signature and hash are required even with an authenticated ID cached", () => {
    const validator = new EventValidator(newStorage(), { now });
    const event = signed();
    const invalid = { ...event, sig: "0".repeat(128) };
    assert.equal(validator.isEventAuthentic(invalid), false);
    assert.equal(validator.verifiedEvents.size, 0);
    assert.equal(validator.isEventAuthentic(event), true);
    assert.equal(validator.isEventAuthentic({ ...event }), true);
    assert.equal(validator.isEventAuthentic(invalid), false);
    assert.equal(validator.isEventAuthentic({ ...event, id: testId(2) }), false);
    assert.equal(validator.isEventAuthentic({ ...event, content: "別の本文" }), false);
});

test("V-02 verified-event cache has a hard capacity", (t) => {
    const previous = CONFIG.MAX_VERIFIED_EVENTS;
    CONFIG.MAX_VERIFIED_EVENTS = 2;
    t.after(() => { CONFIG.MAX_VERIFIED_EVENTS = previous; });
    const validator = new EventValidator(newStorage(), { now });
    for (let i = 0; i < 3; i++) assert.equal(validator.isEventAuthentic(signed({ content: String(i) })), true);
    assert.equal(validator.verifiedEvents.size, 2);
});

test("V-02 byte limits, queue limits, fair scheduling, control priority and recovery", (t) => {
    const first = {}, second = {};
    let clock = 0;
    const received = [];
    const inbox = new RelayInbox((data, socket) => received.push([JSON.parse(data)[0], socket]), () => clock);
    t.after(() => inbox.clear());

    const multiByte = JSON.stringify(["EVENT", "sub", "雨".repeat(Math.ceil(CONFIG.MAX_RELAY_MESSAGE_BYTES / 3))]);
    assert.ok(multiByte.length < CONFIG.MAX_RELAY_MESSAGE_BYTES);
    assert.ok(Buffer.byteLength(multiByte) > CONFIG.MAX_RELAY_MESSAGE_BYTES);
    inbox.receive(multiByte, first);
    assert.equal(inbox.eventCount, 0);

    const data = JSON.stringify(["EVENT", "sub", {}]);
    for (let i = 0; i < CONFIG.RELAY_EVENT_BURST * 3; i++) inbox.receive(data, first);
    const queued = inbox.eventCount;
    assert.ok(queued <= CONFIG.MAX_RELAY_QUEUED_EVENTS && queued < CONFIG.RELAY_EVENT_BURST);
    inbox.receive(data, second);
    inbox.receive('["EOSE","sub"]', second);
    inbox.receive('["OK","id",true,""]', first);
    assert.deepEqual(received, [["OK", first]]);
    inbox.drain();
    assert.deepEqual(received.slice(1, 5), [
        ["EVENT", first], ["EVENT", second], ["EVENT", first], ["EOSE", second],
    ]);
    const reduced = inbox.eventCount;
    inbox.receive(data, first);
    assert.equal(inbox.eventCount, reduced);
    clock += 1000;
    inbox.receive(data, first);
    assert.equal(inbox.eventCount, reduced + 1);
    inbox.drop(first);
    assert.equal(inbox.eventCount + inbox.eventBytes + inbox.controlCount, 0);
});

test("V-02 aggregate and per-relay memory is bounded independently of socket count", (t) => {
    const inbox = new RelayInbox(() => {}, () => 0);
    t.after(() => inbox.clear());
    const large = JSON.stringify(["EVENT", "s", "a".repeat(128 * 1024)]);
    for (let i = 0; i < CONFIG.MAX_RELAYS; i++) {
        const socket = {};
        for (let j = 0; j < 20; j++) {
            inbox.receive(large, socket);
            inbox.receive('["EOSE","s"]', socket);
        }
        const relay = inbox.relays.get(socket);
        assert.ok(relay.bytes <= CONFIG.MAX_RELAY_QUEUED_EVENT_BYTES);
        assert.ok(relay.controls <= CONFIG.MAX_RELAY_QUEUED_CONTROLS);
    }
    assert.ok(inbox.eventBytes <= CONFIG.MAX_QUEUED_RELAY_EVENT_BYTES);
    assert.ok(inbox.controlCount <= CONFIG.MAX_QUEUED_RELAY_CONTROLS);
    inbox.clear();
    assert.equal(inbox.eventCount + inbox.eventBytes + inbox.controlCount, 0);
});

test("V-02 shape and subscription mismatches avoid verification and an invalid copy cannot poison delivery", (t) => {
    const { client, validator, socket } = harness(t);
    const original = validator.isEventAuthentic.bind(validator);
    let checks = 0;
    validator.isEventAuthentic = (...args) => { checks++; return original(...args); };
    const delivered = [];
    client.onEventCallback = (event) => delivered.push(event.id);
    client.startSubscription();
    const valid = signed();
    feed(client, socket, "EVENT", "unknown", valid);
    feed(client, socket, "EVENT", client.subId, { ...valid, tags: [["t", { name: "wrong type" }]] });
    feed(client, socket, "EVENT", client.subId, { ...valid, tags: Array.from({ length: CONFIG.MAX_EVENT_TAGS + 1 }, () => ["t", "x"]) });
    feed(client, socket, "EVENT", client.subId, { ...valid, tags: [["t", "雨".repeat(CONFIG.MAX_EVENT_TAG_VALUE_BYTES)]] });
    feed(client, socket, "EVENT", client.subId, signed({ kind: 0 }));
    client.inbox.drain();
    assert.equal(checks, 0);
    feed(client, socket, "EVENT", client.subId, { ...valid, sig: "0".repeat(128) });
    feed(client, socket, "EVENT", client.subId, valid);
    feed(client, socket, "EVENT", client.subId, valid);
    client.inbox.drain();
    assert.equal(checks, 2);
    assert.deepEqual(delivered, [valid.id]);
});

test("V-02 a verified reference queued immediately before EOSE is still delivered", (t) => {
    const { client, socket } = harness(t);
    const note = signed({ created_at: 100 });
    client.requestEvents([note.id]);
    const ref = requestId(socket, "refs-");
    const delivered = [];
    client.onReferencedEventCallback = (event) => delivered.push(event.id);
    feed(client, socket, "EVENT", ref, note);
    feed(client, socket, "EOSE", ref);
    assert.equal(delivered.length, 0);
    client.inbox.drain();
    assert.deepEqual(delivered, [note.id]);
    assert.equal(client.pendingOneShotKeys.size, 0);
});

test("V-03 automatic and interactive queues stay bounded offline and during reconnect", (t) => {
    const { client, socket } = harness(t);
    client.sockets = [];
    const keys = Array.from({ length: 750 }, (_, i) => testId(i + 1));
    client.requestProfiles(keys);
    assert.equal(client.pendingOneShotKeys.size, CONFIG.MAX_PENDING_ONE_SHOT_KEYS - CONFIG.INTERACTIVE_ONE_SHOT_KEY_RESERVE);
    for (const key of keys) client.requestThread(key);
    assert.equal(client.pendingOneShotKeys.size, CONFIG.MAX_PENDING_ONE_SHOT_KEYS);
    assert.ok(client.oneShotSubscriptionQueue.length <= CONFIG.MAX_ONE_SHOT_QUEUE_SIZE);
    client.sockets = [socket];
    client._drainOneShotSubscriptionQueue();
    assert.equal(client.oneShotSubscriptionFilters.size, CONFIG.MAX_ONE_SHOT_SUBSCRIPTIONS);
    assert.ok(requestId(socket, "thread-"));
    client.connect();
    client.connect();
    assert.ok(client.oneShotSubscriptionQueue.length <= CONFIG.MAX_ONE_SHOT_QUEUE_SIZE);
    assert.equal(client.oneShotSubscriptionQueue.flatMap((request) => request.keys).length, client.pendingOneShotKeys.size);
});

test("V-03 offline batch cap and reconnect discard leave no orphan pending keys", (t) => {
    const { client, socket } = harness(t);
    client.sockets = [];
    const total = CONFIG.MAX_ONE_SHOT_QUEUE_SIZE + 30;
    for (let i = 1; i <= total; i++) client.requestThread(testId(i));
    assert.equal(client.oneShotSubscriptionQueue.length, CONFIG.MAX_ONE_SHOT_QUEUE_SIZE);
    assert.equal(client.pendingOneShotKeys.size, CONFIG.MAX_ONE_SHOT_QUEUE_SIZE);
    client.sockets = [socket];
    client._drainOneShotSubscriptionQueue();
    for (let i = total + 1; i <= total + 10; i++) client.requestThread(testId(i));
    client.connect();
    assert.equal(client.oneShotSubscriptionQueue.length, CONFIG.MAX_ONE_SHOT_QUEUE_SIZE);
    assert.equal(client.pendingOneShotKeys.size, CONFIG.MAX_ONE_SHOT_QUEUE_SIZE);
    assert.equal(client.pendingOneShotKeys.has("thread:" + testId(total + 10)), false);
});

test("V-03 interrupted reference can be requested again after timeout or CLOSED", (t) => {
    const { client, socket } = harness(t);
    const id = testId(3);
    client.requestEvents([id]);
    const first = requestId(socket, "refs-");
    feed(client, socket, "CLOSED", first, "closed");
    client.inbox.drain();
    assert.equal(client.pendingOneShotKeys.size, 0);
    assert.equal(client.requestedReferencedEventIds.has(id), false);
    client.requestEvents([id]);
    assert.equal(socket.sent.filter(([type]) => type === "REQ").length, 2);
});

test("V-03 profile seen IDs are bounded while every eligible note is rendered", (t) => {
    const oldLimit = CONFIG.MAX_SEEN_PROFILE_EVENT_IDS;
    CONFIG.MAX_SEEN_PROFILE_EVENT_IDS = 2;
    t.after(() => { CONFIG.MAX_SEEN_PROFILE_EVENT_IDS = oldLimit; });
    const { client, socket } = harness(t);
    client.requestProfileNotes(author);
    const sub = requestId(socket, "profile-notes-");
    let received = 0;
    client.onProfileEventCallback = () => received++;
    for (let i = 0; i < 3; i++) feed(client, socket, "EVENT", sub, signed({ content: String(i) }));
    client.inbox.drain();
    assert.equal(received, 3);
    assert.equal(client.seenProfileEventIds.size, 2);
});

test("V-02 V-03 UI buffers are bounded and references redraw once per unique batch", () => {
    const ui = new UIManager({ requestProfiles() {} }, newStorage(), {});
    const rendered = [];
    let redraws = 0;
    ui.renderEvent = (event) => rendered.push(event.id);
    ui.rerenderTimelines = ({ preserveScroll }) => { assert.equal(preserveScroll, true); redraws++; };
    for (let i = 1; i <= CONFIG.MAX_EVENT_BUFFER_SIZE + 1; i++) {
        ui.bufferEvent({ id: testId(i), created_at: i });
    }
    assert.equal(ui.eventBuffer.length, CONFIG.MAX_EVENT_BUFFER_SIZE);
    for (let i = 1; i <= 10; i++) {
        ui.storeReferencedEvent({ id: testId(i), pubkey: author });
        ui.storeReferencedEvent({ id: testId(i), pubkey: author });
    }
    assert.equal(redraws, 0);
    ui._flushBuffer();
    assert.equal(rendered.length, CONFIG.MAX_EVENT_BUFFER_SIZE);
    assert.equal(rendered[0], testId(2));
    assert.equal(redraws, 1);
    ui.storeReferencedEvent({ id: testId(1), pubkey: author });
    ui._flushBuffer();
    assert.equal(redraws, 1);
});

test("V-04 external images are off by default, HTTPS-only with no referrer, and cleared on changes", () => {
    const storage = newStorage();
    assert.equal(storage.getLoadExternalProfileImages(), false);
    let picture = "https://images.invalid/alice.png";
    let current = null;
    const requests = [];
    const icon = {
        getAttribute() { return current; },
        removeAttribute() { current = null; },
        set src(url) { requests.push([url, this.referrerPolicy]); current = url; },
    };
    const fallback = {};
    const ui = new UIManager({}, storage, { getProfile: () => ({ picture, displayName: "Alice" }) });
    ui.profilePubkey = author;
    ui.dom.profile = { icon, iconFallback: fallback };
    ui.refreshProfilePicture();
    assert.deepEqual(requests, []);
    storage.saveLoadExternalProfileImages(true);
    ui.refreshProfilePicture();
    assert.deepEqual(requests, [[picture, "no-referrer"]]);
    const oldLoad = icon.onload;
    icon.onerror();
    assert.equal(fallback.hidden, false);
    for (const url of ["http://images.invalid/a.png", "https://user:secret@images.invalid/a", "/avatar.png", "data:,"]) {
        picture = url;
        assert.equal(normalizeProfilePictureUrl(url), "");
        ui.refreshProfilePicture();
    }
    oldLoad();
    assert.equal(icon.hidden, true);
    picture = "https://images.invalid/bob.png";
    ui.refreshProfilePicture();
    icon.onload();
    assert.equal(fallback.hidden, true);
    storage.saveLoadExternalProfileImages(false);
    ui.refreshProfilePicture();
    assert.equal(current, null);
    assert.equal(icon.hidden, true);
    assert.equal(requests.length, 2);
});

test("V-05 event timestamp boundaries are enforced and only home uses the actual sent since", (t) => {
    const { client, validator, socket } = harness(t);
    for (const created_at of [-1, 0.1, Number.MAX_SAFE_INTEGER + 1, timestamp + CONFIG.MAX_FUTURE_EVENT_SECONDS + 1]) {
        assert.equal(validator.isEventAuthentic(signed({ created_at })), false);
    }
    assert.equal(validator.isEventAuthentic(signed({ created_at: timestamp + CONFIG.MAX_FUTURE_EVENT_SECONDS })), true);
    client.startSubscription();
    const filter = socket.sent.find(([type]) => type === "REQ")[2];
    const before = signed({ created_at: filter.since - 1 });
    const boundary = signed({ created_at: filter.since });
    const home = [];
    const profile = [];
    client.onEventCallback = (event) => home.push(event.id);
    client.onProfileEventCallback = (event) => profile.push(event.id);
    feed(client, socket, "EVENT", client.subId, before);
    feed(client, socket, "EVENT", client.subId, boundary);
    client.requestProfileNotes(author);
    feed(client, socket, "EVENT", requestId(socket, "profile-notes-"), before);
    client.inbox.drain();
    assert.deepEqual(home, [boundary.id]);
    assert.deepEqual(profile, [before.id]);
});

test("V-05 V-08 valid metadata survives malformed updates and uses deterministic timestamp ties", () => {
    const store = new ProfileStore();
    const base = { pubkey: author, kind: 0, created_at: 2, id: testId(2) };
    assert.ok(store.upsertMetadata({ ...base, content: '{"display_name":"Alice"}' }));
    for (const content of ["null", "[]", "1", '"string"', "{", '{"name":false}', '{"about":{}}', '{"picture":[]}']) {
        assert.equal(store.upsertMetadata({ ...base, created_at: 3, content }), null);
        assert.equal(store.getProfile(author).displayName, "Alice");
    }
    assert.equal(store.upsertMetadata({ ...base, id: testId(3), content: '{"name":"Later ID"}' }), null);
    assert.ok(store.upsertMetadata({ ...base, id: testId(1), content: '{"name":"Earlier ID"}' }));
    assert.equal(store.getProfile(author).displayName, "Earlier ID");
    assert.ok(store.upsertMetadata({ ...base, created_at: 4, content: "{}" }));
    assert.equal(store.getProfile(author).displayName, author.slice(0, 8));
});

test("V-07 valid-looking changes and destructive NIP-07 argument edits never send an event", async (t) => {
    const { client, socket } = harness(t);
    const previous = globalThis.window;
    globalThis.window = { nostr: { getPublicKey: async () => author } };
    t.after(() => { globalThis.window = previous; });

    const changes = [
        (event) => finalizeEvent({ ...event, content: "別の本文" }, signerKey),
        (event) => finalizeEvent({ ...event, kind: 7 }, signerKey),
        (event) => finalizeEvent({ ...event, created_at: event.created_at + 1 }, signerKey),
        (event) => finalizeEvent({ ...event, tags: [] }, signerKey),
        (event) => finalizeEvent({ ...event }, otherKey),
        (event) => {
            event.tags[0][1] = "Changed";
            return finalizeEvent(event, signerKey);
        },
        () => null,
    ];
    for (const change of changes) {
        globalThis.window.nostr.signEvent = async (event) => change(event);
        await assert.rejects(client.publish("本文"), /署名結果/);
    }
    assert.deepEqual(socket.sent, []);
});

test("V-07 matching post, reaction and repost still wait for relay ACK; rejected signing can be retried", async (t) => {
    const { client, socket, sockets } = harness(t, 2);
    const oldWindow = globalThis.window;
    const target = signed();
    globalThis.window = { nostr: {
        getPublicKey: async () => author,
        signEvent: async () => { throw new Error("署名を拒否"); },
    } };
    t.after(() => { globalThis.window = oldWindow; });
    await assert.rejects(client.sendReaction(target), /署名を拒否/);
    globalThis.window.nostr.signEvent = async (event) => finalizeEvent(event, signerKey);

    for (const [kind, send] of [
        [1, () => client.publish("投稿")],
        [7, () => client.sendReaction(target)],
        [6, () => client.sendRepost(target)],
    ]) {
        const operation = send();
        await setImmediate();
        const [type, event] = socket.sent.at(-1);
        assert.equal(type, "EVENT");
        assert.equal(event.kind, kind);
        const untrusted = { ...socket, _relayUrl: socket._relayUrl };
        client.sockets.push(untrusted);
        feed(client, untrusted, "OK", event.id, true, "unrelated socket");
        assert.equal(client.pendingEventAcks.has(event.id), true);
        client.sockets.pop();
        feed(client, sockets[1], "OK", event.id, true, "");
        assert.equal((await operation).id, event.id);
    }
});

test("V-09 only authentic kind 1 targets can be embedded or resolved for kind 6", async (t) => {
    const { client, socket } = harness(t);
    const note = signed();
    const otherKind = signed({ kind: 7 });
    const build = (target, content, tags = [["e", target.id], ["p", target.pubkey]]) => signed({ kind: 6, tags, content });
    const valid = build(note, JSON.stringify(note));
    const empty = build(note, "");
    const incorrectKind = build(otherKind, JSON.stringify(otherKind));
    const incorrectId = build(note, JSON.stringify(signed({ content: "別の投稿" })));
    const incorrectSig = build(note, JSON.stringify({ ...note, sig: "0".repeat(128) }));
    assert.equal(client.getRepostTarget(valid)?.id, note.id);
    assert.equal(client.getRepostTarget(empty, note)?.id, note.id);
    assert.equal(client.getRepostTarget(empty, otherKind), null);
    for (const event of [incorrectKind, incorrectId, incorrectSig]) assert.equal(client.getRepostTarget(event), null);
    const delivered = [];
    client.onEventCallback = (event) => delivered.push(event.id);
    client.startSubscription();
    for (const event of [valid, empty, incorrectKind, incorrectId, incorrectSig]) feed(client, socket, "EVENT", client.subId, event);
    client.inbox.drain();
    assert.deepEqual(delivered, [valid.id, empty.id]);
    await assert.rejects(client.sendRepost(otherKind), /有効なテキスト投稿/);
});
