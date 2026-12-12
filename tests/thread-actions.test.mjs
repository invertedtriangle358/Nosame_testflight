import assert from "node:assert/strict";
import { test } from "node:test";
import { NOSTR_KINDS } from "../config.js";
import { EventReference } from "../event-reference.js";
import { UIManager } from "../ui.js";

const hex = (char) => char.repeat(64);
const note = { id: hex("a"), pubkey: hex("1"), kind: NOSTR_KINDS.TEXT, tags: [] };

function cardFixture(threadTarget = note) {
    const ui = new UIManager({}, {}, {});
    const opener = {};
    const bodyText = {};
    const classes = new Set();
    const opened = [];
    let selection = null;
    let click;
    ui.showThread = (event) => opened.push(event);

    const card = {
        classList: classes,
        querySelector: () => opener,
        ownerDocument: { getSelection: () => selection },
        contains: (node) => node === bodyText,
        addEventListener: (type, handler) => {
            assert.equal(type, "click");
            click = handler;
        },
    };
    ui._enableNoteThreadTap(card, threadTarget);
    return {
        classes,
        opened,
        opener,
        selectBody: () => { selection = { isCollapsed: false, anchorNode: bodyText }; },
        tap: (control = null, detail = 1, defaultPrevented = false) =>
            click?.({ target: { closest: () => control }, detail, defaultPrevented }),
    };
}

test("tapping a card opens its conversation while its separate controls keep their own actions", () => {
    const card = cardFixture();
    assert.ok(card.classes.has("note-opens-thread"));
    card.tap({});
    card.tap(null, 1, true);
    assert.deepEqual(card.opened, []);

    card.tap();
    card.tap(card.opener);
    assert.deepEqual(card.opened, [note, note]);
});

test("selecting text does not open a conversation, and the native opener remains keyboard operable", () => {
    const card = cardFixture();
    card.selectBody();
    card.tap(card.opener);
    assert.deepEqual(card.opened, []);
    card.tap(card.opener, 0);
    assert.deepEqual(card.opened, [note]);

    const unresolvedRepost = cardFixture(null);
    unresolvedRepost.tap();
    assert.deepEqual(unresolvedRepost.opened, []);
    assert.equal(unresolvedRepost.classes.has("note-opens-thread"), false);
});

test("the conversation includes a verified repost target immediately and reuses the current thread", (t) => {
    const requests = [];
    const ui = new UIManager({
        requestProfiles() {},
        stopProfileNotes() {},
        requestEvents: (ids) => requests.push(...ids),
        requestThread: (id) => requests.push(id),
    }, {}, {});
    t.after(() => clearTimeout(ui.bufferTimer));
    ui.dom = {
        profilePage: { hidden: false, setAttribute() {} },
        timeline: { style: {} },
    };
    ui.rerenderTimelines = () => {};

    ui.showThread({ ...note, kind: NOSTR_KINDS.REPOST });
    assert.deepEqual(requests, []);
    ui.showThread(note);
    assert.equal(ui.threadRootId, note.id);
    assert.equal(ui.referencedEvents.get(note.id), note);
    assert.deepEqual(requests, [note.id, note.id]);
    ui.showThread(note);
    assert.deepEqual(requests, [note.id, note.id]);
});

test("NIP-10 reply tags keep the root and parent of text notes and reject non-text targets", () => {
    assert.deepEqual(EventReference.buildReplyTags(note), [
        ["e", note.id, "", "root", note.pubkey],
        ["p", note.pubkey],
    ]);
    const reply = {
        id: hex("b"),
        pubkey: hex("2"),
        kind: NOSTR_KINDS.TEXT,
        tags: [["e", note.id, "", "root", note.pubkey], ["p", note.pubkey]],
    };
    assert.deepEqual(EventReference.buildReplyTags(reply), [
        ["e", note.id, "", "root", note.pubkey],
        ["e", reply.id, "", "reply", reply.pubkey],
        ["p", reply.pubkey],
        ["p", note.pubkey],
    ]);
    assert.deepEqual(EventReference.buildReplyTags({ ...note, kind: NOSTR_KINDS.REPOST }), []);
});
