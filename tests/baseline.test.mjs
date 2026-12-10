import assert from "node:assert/strict";
import { test } from "node:test";
import { CONFIG, NOSTR_KINDS } from "../config.js";
import { NostrClient } from "../nostr-client.js";
import { StorageManager } from "../nostr-stores.js";
import { SettingsUIHandler, UIManager } from "../ui.js";

function createFakeSocket(url = "wss://relay.example") {
    return {
        _relayUrl: url,
        readyState: WebSocket.OPEN,
        sent: [],
        send(data) {
            this.sent.push(data);
        },
        close() {
            this.readyState = WebSocket.CLOSED;
        },
    };
}

function createClientFactory(NostrClient) {
    return function createClient({
        relays = ["wss://relay.example"],
        isEventAuthentic = () => true,
        isEventContentSizeAllowed = () => true,
        isContentInvalid = () => false,
        isPubkeyBlocked = () => false,
    } = {}) {
        const storage = {
            getRelays: () => relays,
        };
        const validator = {
            isEventShapeValid: () => true,
            isEventAuthentic,
            isEventContentSizeAllowed,
            isContentInvalid,
            isPubkeyBlocked,
        };

        return new NostrClient(storage, validator);
    };
}

function createRelaySettingsHandler(SettingsUIHandler, values) {
    const alerts = [];
    globalThis.alert = (message) => alerts.push(message);

    const handler = new SettingsUIHandler(
        {
            buttons: {},
            inputs: {},
            lists: {
                relays: {
                    querySelectorAll: () => values.map((value) => ({ value })),
                },
            },
        },
        {},
        {},
        {}
    );

    return { handler, alerts };
}

globalThis.WebSocket = {
    CONNECTING: 0,
    OPEN: 1,
    CLOSED: 3,
};

const createClient = createClientFactory(NostrClient);
const hex = (char) => char.repeat(64);
const eventId = (number) => number.toString(16).padStart(64, "0");
const relayRequests = (socket) => socket.sent.map(JSON.parse).filter(([type]) => type === "REQ");
const endStoredEvents = (client, socket, subId) => {
    client._handleMessage({ data: JSON.stringify(["EOSE", subId]) }, socket);
    client.inbox.drain();
};

test("requestProfiles sends only valid unique pubkeys and stores expected authors", () => {
    const client = createClient();
    const socket = createFakeSocket();
    const pubkey = hex("a");

    client.sockets = [socket];
    client.requestProfiles([pubkey, pubkey.toUpperCase(), "invalid"]);

    assert.equal(socket.sent.length, 1);

    const [, subId, filter] = JSON.parse(socket.sent[0]);
    assert.equal(filter.kinds[0], NOSTR_KINDS.METADATA);
    assert.deepEqual(filter.authors, [pubkey]);
    assert.deepEqual(client.oneShotSubscriptionFilters.get(subId).request.keys, [pubkey]);
});

test("profile one-shot subscription ignores metadata from unrequested pubkeys", () => {
    const client = createClient();
    const socket = createFakeSocket();
    const expectedPubkey = hex("a");
    const unexpectedPubkey = hex("b");
    let metadataCount = 0;

    client.sockets = [socket];
    client.onMetadataCallback = () => {
        metadataCount += 1;
    };
    client.requestProfiles([expectedPubkey]);

    const [, subId] = JSON.parse(socket.sent[0]);
    client._handleMessage({
        data: JSON.stringify([
            "EVENT",
            subId,
            {
                id: hex("1"),
                pubkey: unexpectedPubkey,
                kind: NOSTR_KINDS.METADATA,
                content: "{}",
            },
        ]),
    }, socket);

    client._handleMessage({
        data: JSON.stringify([
            "EVENT",
            subId,
            {
                id: hex("2"),
                pubkey: expectedPubkey,
                kind: NOSTR_KINDS.METADATA,
                content: "{}",
            },
        ]),
    }, socket);

    client.inbox.drain();
    assert.equal(metadataCount, 1);
    endStoredEvents(client, socket, subId);
});

test("referenced event subscription ignores events whose id was not requested", () => {
    const client = createClient();
    const socket = createFakeSocket();
    const requestedId = hex("3");
    const injectedId = hex("4");
    let referencedCount = 0;

    client.sockets = [socket];
    client.onReferencedEventCallback = () => {
        referencedCount += 1;
    };
    client.requestEvents([requestedId]);

    const [, subId] = JSON.parse(socket.sent[0]);
    client._handleMessage({
        data: JSON.stringify([
            "EVENT",
            subId,
            {
                id: injectedId,
                pubkey: hex("a"),
                kind: NOSTR_KINDS.TEXT,
                content: "injected",
            },
        ]),
    }, socket);

    client._handleMessage({
        data: JSON.stringify([
            "EVENT",
            subId,
            {
                id: requestedId,
                pubkey: hex("a"),
                kind: NOSTR_KINDS.TEXT,
                content: "requested",
            },
        ]),
    }, socket);

    client.inbox.drain();
    assert.equal(referencedCount, 1);
    endStoredEvents(client, socket, subId);
});

test("oversized relay messages are ignored before JSON parsing", () => {
    const client = createClient();

    assert.doesNotThrow(() => {
        client._handleMessage({ data: "[".repeat(CONFIG.MAX_RELAY_MESSAGE_BYTES + 1) });
    });
});

test("broadcast resolves on accepted OK and rejects when all relays reject", async () => {
    const acceptedClient = createClient();
    const acceptedSocket = createFakeSocket();
    const acceptedEvent = { id: hex("5") };

    acceptedClient.sockets = [acceptedSocket];
    const accepted = acceptedClient._broadcast(acceptedEvent);
    acceptedClient._handleMessage({
        data: JSON.stringify(["OK", acceptedEvent.id, true, ""]),
    }, acceptedSocket);
    await assert.doesNotReject(accepted);

    const rejectedClient = createClient();
    const rejectedSocket = createFakeSocket();
    const rejectedEvent = { id: hex("6") };

    rejectedClient.sockets = [rejectedSocket];
    const rejected = rejectedClient._broadcast(rejectedEvent);
    rejectedClient._handleMessage({
        data: JSON.stringify(["OK", rejectedEvent.id, false, "blocked"]),
    }, rejectedSocket);
    await assert.rejects(rejected, /blocked/);
});

test("connect clears request caches so failed profile and reference requests can be retried", () => {
    const client = createClient({ relays: [] });

    client.requestedProfilePubkeys.set(hex("a"), Date.now());
    client.requestedReferencedEventIds.set(hex("b"), Date.now());
    client.connect();

    assert.equal(client.requestedProfilePubkeys.size, 0);
    assert.equal(client.requestedReferencedEventIds.size, 0);
});

test("full one-shot queue sends all waiting request types as relays finish", () => {
    const client = createClient();
    const first = createFakeSocket();
    const second = createFakeSocket("wss://other.example");
    client.sockets = [first, second];

    const limit = CONFIG.MAX_ONE_SHOT_SUBSCRIPTIONS;
    for (let index = 0; index < limit; index += 1) {
        client.requestProfiles([eventId(index)]);
    }
    const profiles = [eventId(100), eventId(101)];
    const reference = eventId(102);
    const root = eventId(103);
    client.requestProfiles([profiles[0]]);
    client.requestProfiles(profiles);
    client.requestEvents([reference]);
    client.requestThread(root);
    client.requestThread(root);

    const initial = relayRequests(first);
    assert.equal(initial.length, limit);
    endStoredEvents(client, first, initial[0][1]);
    assert.equal(relayRequests(first).length, limit);
    assert.equal(client.oneShotSubscriptionFilters.size, limit);

    endStoredEvents(client, second, initial[0][1]);
    assert.equal(relayRequests(first).length, limit + 1);
    assert.equal(client.oneShotSubscriptionFilters.size, limit);
    for (const [, subId] of initial.slice(1)) {
        endStoredEvents(client, first, subId);
        endStoredEvents(client, second, subId);
    }

    const queued = relayRequests(first).slice(limit);
    assert.deepEqual(queued.map(([, , filter]) => filter), [
        { kinds: [NOSTR_KINDS.TEXT], "#e": [root], limit: CONFIG.THREAD_REQUEST_LIMIT },
        { kinds: [NOSTR_KINDS.METADATA], authors: profiles, limit: 2 },
        { kinds: [NOSTR_KINDS.TEXT, NOSTR_KINDS.REPOST], ids: [reference], limit: 1 },
    ]);
    assert.deepEqual(relayRequests(second).slice(limit), queued);
    for (const [, subId] of queued) {
        endStoredEvents(client, first, subId);
        endStoredEvents(client, second, subId);
    }
    assert.equal(client.oneShotSubscriptionFilters.size, 0);
    assert.equal(client.pendingOneShotKeys.size, 0);
});

test("one-shot timeout opens a slot when a relay does not send EOSE", async () => {
    const client = createClient();
    const socket = createFakeSocket();
    client.sockets = [socket];
    const { MAX_ONE_SHOT_SUBSCRIPTIONS, ONE_SHOT_SUBSCRIPTION_TIMEOUT_MS } = CONFIG;
    try {
        CONFIG.MAX_ONE_SHOT_SUBSCRIPTIONS = 1;
        CONFIG.ONE_SHOT_SUBSCRIPTION_TIMEOUT_MS = 1;
        client.requestThread(eventId(1));
        client.requestThread(eventId(2));
        assert.equal(relayRequests(socket).length, 1);
        await new Promise((resolve) => setTimeout(resolve, 1));
        assert.equal(relayRequests(socket).length, 2);
        assert.equal(JSON.parse(socket.sent[1])[0], "CLOSE");
        endStoredEvents(client, socket, relayRequests(socket)[1][1]);
    } finally {
        CONFIG.MAX_ONE_SHOT_SUBSCRIPTIONS = MAX_ONE_SHOT_SUBSCRIPTIONS;
        CONFIG.ONE_SHOT_SUBSCRIPTION_TIMEOUT_MS = ONE_SHOT_SUBSCRIPTION_TIMEOUT_MS;
    }
});

test("queued work waits for an open relay and survives rebuilding connections", () => {
    const client = createClient({ relays: [] });
    const profile = eventId(21);
    client.requestProfiles([profile]);
    const first = createFakeSocket();
    client._attachSocketListeners(first);
    client.sockets = [first];
    first.onopen();
    assert.equal(relayRequests(first).length, 1);

    client.connect();
    const second = createFakeSocket();
    client._attachSocketListeners(second);
    client.sockets = [second];
    second.onopen();
    const requests = relayRequests(second);
    assert.equal(requests.length, 1);
    assert.deepEqual(requests[0][2].authors, [profile]);
    endStoredEvents(client, second, requests[0][1]);
});

test("editing and removing filters immediately updates cached timeline, profile and previews", () => {
    const author = eventId(1);
    const filtered = { id: eventId(2), kind: NOSTR_KINDS.TEXT, pubkey: author, content: "muted" };
    const other = { id: eventId(3), kind: NOSTR_KINDS.TEXT, pubkey: author, content: "ordinary" };
    const reply = {
        id: eventId(4),
        kind: NOSTR_KINDS.TEXT,
        pubkey: eventId(5),
        content: "reply",
        tags: [["e", filtered.id, "", "root"], ["q", filtered.id]],
    };
    const repost = {
        id: eventId(6),
        kind: NOSTR_KINDS.REPOST,
        pubkey: reply.pubkey,
        content: "",
        tags: [["e", filtered.id]],
    };

    let words = [];
    let blocked = [];
    const storage = {
        getUserNgWords: () => [...words],
        saveUserNgWords: (values) => { words = [...values]; },
        getBlockedPubkeys: () => [...blocked],
        saveBlockedPubkeys: (values) => { blocked = [...values]; },
        getHideContentWarnings: () => false,
    };
    const validator = {
        isContentInvalid: (text) => words.some((word) => text.includes(word)),
        isPubkeyBlocked: (pubkey) => blocked.includes(pubkey),
    };
    const client = new NostrClient(storage, { ...validator, isEventAuthentic: () => true });
    const ui = new UIManager(client, storage, {});
    const createList = () => ({
        children: [],
        set innerHTML(html) { this.children = []; },
        appendChild(row) { this.children.push(row); },
    });
    const timeline = createList();
    const profileTimeline = createList();
    ui.dom = { timeline, profileTimeline };
    ui._renderEventInto = (view, event) => view.appendChild(event.id);
    ui._scrollTimelineToLatest = () => {};
    ui._renderEmbeddedEvent = (event) => event.id;
    ui.events = [filtered, other, reply, repost];
    ui.timelineEventIds = new Set(ui.events.map((event) => event.id));
    ui.profilePubkey = author;

    const ngWords = createList();
    const blockedPubkeys = createList();
    const ngInput = { value: "muted" };
    const blockedInput = { value: author };
    const settings = new SettingsUIHandler({
        lists: { ngWords, blockedPubkeys },
        inputs: { ng: ngInput, blockedPubkey: blockedInput },
    }, storage, {}, ui);

    const originalDocument = globalThis.document;
    globalThis.document = {
        createElement() {
            const input = {};
            const button = {};
            return { input, button, querySelector: (selector) => selector === "input" ? input : button };
        },
    };
    try {
        settings._addNgWord();
        assert.deepEqual(timeline.children, [other.id, reply.id]);
        assert.deepEqual(profileTimeline.children, [other.id]);
        assert.equal(ui._getEmbeddedEvent(reply), null);
        assert.equal(ui._renderReplyContext(filtered, { id: filtered.id }), "");

        ngWords.children[0].input.oninput({ target: { value: "ordinary" } });
        assert.deepEqual(profileTimeline.children, [filtered.id]);
        ngWords.children[0].button.onclick();
        assert.deepEqual(profileTimeline.children, [filtered.id, other.id]);
        assert.equal(ui._getEmbeddedEvent(reply), filtered);

        settings._addBlockedPubkey();
        assert.deepEqual(timeline.children, [reply.id]);
        assert.deepEqual(profileTimeline.children, []);
        ui.threadRootId = filtered.id;
        ui.profilePubkey = null;
        ui.rerenderTimelines();
        assert.deepEqual(timeline.children, [reply.id]);
        blockedPubkeys.children[0].button.onclick();
        assert.deepEqual(timeline.children, [filtered.id, reply.id, repost.id]);
    } finally {
        globalThis.document = originalDocument;
    }
});

test("draft relay collection trims empty values and accepts valid wss URLs", () => {
    const { handler } = createRelaySettingsHandler(SettingsUIHandler, [
        "  wss://relay.example  ",
        "",
        "wss://relay2.example",
    ]);

    assert.deepEqual(handler._getDraftRelays(), [
        "wss://relay.example",
        "wss://relay2.example",
    ]);
});

test("draft relay collection rejects non-wss URLs", () => {
    const { handler, alerts } = createRelaySettingsHandler(SettingsUIHandler, ["https://relay.example"]);

    assert.equal(handler._getDraftRelays(), null);
    assert.equal(alerts.length, 1);
});

test("draft relay collection rejects duplicates after trailing slash normalization", () => {
    const { handler, alerts } = createRelaySettingsHandler(SettingsUIHandler, [
        "wss://relay.example",
        "wss://relay.example/",
    ]);

    assert.equal(handler._getDraftRelays(), null);
    assert.equal(alerts.length, 1);
});

test("composer side defaults to right, switches immediately and restores from storage", () => {
    const data = new Map();
    const adapter = {
        getItem: (key) => data.get(key) ?? null,
        setItem: (key, value) => data.set(key, value),
    };
    const listeners = new Map();
    const composerSide = {
        addEventListener: (name, listener) => listeners.set(name, listener),
    };
    const dom = { main: { dataset: {} }, buttons: {}, inputs: { composerSide } };
    const settings = new SettingsUIHandler(dom, new StorageManager(adapter), {}, {});
    settings.syncComposerSide();
    settings.setupListeners();
    assert.equal(dom.main.dataset.composerSide, "right");
    assert.equal(composerSide.value, "right");

    composerSide.value = "left";
    listeners.get("change")({ target: composerSide });
    assert.equal(dom.main.dataset.composerSide, "left");
    assert.equal(new StorageManager(adapter).getComposerSide(), "left");

    composerSide.value = "right";
    listeners.get("change")({ target: composerSide });
    assert.equal(dom.main.dataset.composerSide, "right");
    assert.equal(new StorageManager(adapter).getComposerSide(), "right");

    data.set("composerSide", JSON.stringify("invalid"));
    assert.equal(new StorageManager(adapter).getComposerSide(), "right");
});
