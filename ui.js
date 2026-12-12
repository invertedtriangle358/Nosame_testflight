import { CONFIG, NOSTR_KINDS, UI_STRINGS } from "./config.js";
import { EventReference } from "./event-reference.js";
import { NostrCodec } from "./nostr-codec.js";
import { normalizeProfilePictureUrl, parseRelayUrl } from "./nostr-stores.js";

const NOTE_ACTION_LABELS = {
    reaction: { label: "リアクション", completed: "リアクション済み" },
    reply: { label: "返答" },
    quote: { label: "引用" },
    repost: { label: "拡散", completed: "拡散済み" },
};

export class SettingsUIHandler {
    constructor(dom, storage, client, ui) {
        this.dom = dom;
        this.storage = storage;
        this.client = client;
        this.ui = ui;
    }

    setupListeners() {
        const btn = this.dom.buttons;

        btn.addRelay?.addEventListener("click", () => this._addRelay());
        btn.saveRelays?.addEventListener("click", () => this._saveRelays());
        btn.addNg?.addEventListener("click", () => this._addNgWord());
        btn.saveNg?.addEventListener("click", () => this._saveNgWords());
        btn.addBlockedPubkey?.addEventListener("click", () => this._addBlockedPubkey());
        btn.saveBlockedPubkeys?.addEventListener("click", () => this._saveBlockedPubkeys());

        this.dom.inputs.composerSide?.addEventListener("change", (event) => {
            this.storage.saveComposerSide(event.target.value);
            this.syncComposerSide();
        });

        this.dom.inputs.hideContentWarnings?.addEventListener("change", (e) => {
            this.storage.saveHideContentWarnings(e.target.checked);
            this.ui.rerenderTimelines();
        });
        this.dom.inputs.loadExternalProfileImages?.addEventListener("change", (e) => {
            this.storage.saveLoadExternalProfileImages(e.target.checked);
            this.ui.refreshProfilePicture();
        });
    }

    syncContentWarningToggle() {
        if (!this.dom.inputs.hideContentWarnings) return;
        this.dom.inputs.hideContentWarnings.checked = this.storage.getHideContentWarnings();
    }

    syncProfileImageToggle() {
        if (!this.dom.inputs.loadExternalProfileImages) return;
        this.dom.inputs.loadExternalProfileImages.checked = this.storage.getLoadExternalProfileImages();
    }

    syncComposerSide() {
        const side = this.storage.getComposerSide();
        if (this.dom.main) this.dom.main.dataset.composerSide = side;
        if (this.dom.inputs.composerSide) this.dom.inputs.composerSide.value = side;
    }
    
    updateRelayList({ resetDraft = false } = {}) {
        const container = this.dom.lists.relays;
        if (!container) return;

        if (!resetDraft && container.querySelector(".relay-row")) {
            [...container.querySelectorAll(".relay-row")]
                .forEach((row) => this._updateRelayRowStatus(row));
            return;
        }

        container.innerHTML = "";
        this.storage.getRelays().forEach((url) => this._appendRelayRow(url));
    }

    _updateRelayRowStatus(row) {
        const statusSpan = row.querySelector(".relay-status");
        const inputUrl = row.querySelector(".relay-url-input")?.value?.trim();
        const url = inputUrl || row.dataset.relayUrl || "";
        const isConnected = this._isValidRelayUrl(url) && this.client.getRelayStatus(url);

        if (!statusSpan) return;
        statusSpan.textContent = isConnected ? "🔵" : "🔴";
        statusSpan.title = isConnected ? "接続中" : "未接続";
    }

    _appendRelayRow(url) {
        const container = this.dom.lists.relays;
        if (!container) return;

        const row = document.createElement("div");
        row.className = "relay-row";
        row.dataset.relayUrl = url;

        const isConnected = this.client.getRelayStatus(url);
        row.innerHTML = `
            <span class="relay-status" title="${isConnected ? '接続中' : '未接続'}">
                ${isConnected ? '🔵' : '🔴'}
            </span>
            <input type="text" value="${this.ui._escape(url)}" class="relay-url-input">
            <button class="btn-delete-relay" type="button">×</button>
        `;

        row.querySelector(".btn-delete-relay").onclick = () => row.remove();
        container.appendChild(row);
    }

    _isValidRelayUrl(url) {
        return parseRelayUrl(url) !== null;
    }

    _relayKey(url) {
        return String(url ?? "").trim().replace(/\/+$/, "");
    }

    _getDraftRelays() {
        const container = this.dom.lists.relays;
        if (!container) return [];

        const urls = [...container.querySelectorAll(".relay-url-input")]
            .map((input) => input.value.trim())
            .filter(Boolean);
        if (urls.length > CONFIG.MAX_RELAYS) {
            alert(UI_STRINGS.TOO_MANY_RELAYS);
            return null;
        }
        const seen = new Set();
        const relays = [];

        for (const url of urls) {
            if (!this._isValidRelayUrl(url)) {
                alert(UI_STRINGS.INVALID_WSS);
                return null;
            }

            const key = this._relayKey(url);
            if (seen.has(key)) {
                alert(UI_STRINGS.DUPLICATE_RELAY);
                return null;
            }

            seen.add(key);
            relays.push(url);
        }

        return relays;
    }

    updateNgList() {
            const container = this.dom.lists.ngWords;
            if (!container) return;
            container.innerHTML = "";

        const words = this.storage.getUserNgWords();
        words.forEach((word, idx) => {
            const row = document.createElement("div");
            row.className = "ng-word-item";
            row.innerHTML = `
                <input type="text" value="${this.ui._escape(word)}">
                <button class="btn-delete-ng" type="button">×</button>
            `;

            row.querySelector("input").oninput = (e) => {
                words[idx] = e.target.value.trim();
                this.storage.saveUserNgWords(words.filter(Boolean));
                this.ui.rerenderTimelines();
            };

            row.querySelector(".btn-delete-ng").onclick = () => {
                words.splice(idx, 1);
                this.storage.saveUserNgWords(words);
                this.updateNgList();
                this.ui.rerenderTimelines();
            };

            container.appendChild(row);
        });
    }

    updateBlockedPubkeyList() {
        const container = this.dom.lists.blockedPubkeys;
        if (!container) return;
        container.innerHTML = "";

        const pubkeys = this.storage.getBlockedPubkeys();
        pubkeys.forEach((pubkey, idx) => {
            const row = document.createElement("div");
            row.className = "ng-word-item";
            row.innerHTML = `
                <input type="text" value="${this.ui._escape(this.ui._formatNpub(pubkey).short)}" title="${this.ui._escape(pubkey)}" disabled>
                <button class="btn-delete-blocked" type="button">×</button>
            `;

            row.querySelector(".btn-delete-blocked").onclick = () => {
                pubkeys.splice(idx, 1);
                this.storage.saveBlockedPubkeys(pubkeys);
                this.updateBlockedPubkeyList();
                this.ui.rerenderTimelines();
            };

            container.appendChild(row);
        });
    }

    _addRelay() {
        const input = this.dom.inputs.relay;
        const url = input?.value?.trim();
        if (!url) return;

        if (!this._isValidRelayUrl(url)) {
            alert(UI_STRINGS.INVALID_WSS);
            return;
        }

        const relays = this._getDraftRelays();
        if (!relays) return;
        if (relays.length >= CONFIG.MAX_RELAYS) {
            alert(UI_STRINGS.TOO_MANY_RELAYS);
            return;
        }

        const key = this._relayKey(url);
        if (relays.some((relay) => this._relayKey(relay) === key)) {
            alert(UI_STRINGS.DUPLICATE_RELAY);
            return;
        }

        this._appendRelayRow(url);
        input.value = "";
    }

    _saveRelays() {
        const relays = this._getDraftRelays();
        if (!relays) return;

        this.storage.saveRelays(relays);
        this.updateRelayList({ resetDraft: true });
        alert(UI_STRINGS.SAVE_RELAY_SUCCESS);
        this.ui.toggleSettingsPanel(false);
        this.client.connect();
        this.client.startSubscription();
    }

    _addNgWord() {
        const input = this.dom.inputs.ng;
        const word = input?.value?.trim();
        if (!word) return;

        const words = this.storage.getUserNgWords();
        if (words.includes(word)) {
            alert(UI_STRINGS.DUPLICATE_NG);
            return;
        }

        words.push(word);
        this.storage.saveUserNgWords(words);
        input.value = "";
        this.updateNgList();
        this.ui.rerenderTimelines();
    }

    _saveNgWords() {
        alert(UI_STRINGS.SAVE_NG_SUCCESS);
        this.ui.toggleSettingsPanel(false);
    }

    _addBlockedPubkey() {
        const input = this.dom.inputs.blockedPubkey;
        const rawValue = input?.value?.trim();
        if (!rawValue) return;

        let normalized;
        try {
            normalized = NostrCodec.normalizePubkey(rawValue);
        } catch {
            alert(UI_STRINGS.INVALID_PUBKEY);
            return;
        }

        const pubkeys = this.storage.getBlockedPubkeys();
        if (pubkeys.includes(normalized)) {
            alert(UI_STRINGS.DUPLICATE_BLOCKED_PUBKEY);
            return;
        }

        pubkeys.push(normalized);
        this.storage.saveBlockedPubkeys(pubkeys);
        input.value = "";
        this.updateBlockedPubkeyList();
        this.ui.rerenderTimelines();
    }

    _saveBlockedPubkeys() {
        alert(UI_STRINGS.SAVE_BLOCKED_SUCCESS);
        this.ui.toggleSettingsPanel(false);
    }
}

export class UIManager {
    constructor(client, storage, profiles) {
        this.client = client;
        this.storage = storage;
        this.profiles = profiles;
        this.dom = {};

        this.eventBuffer = [];
        this.bufferTimer = null;
        this.referencedEventsDirty = false;
        this.profileRefreshQueue = new Set();
        this.settingsHandler = null;
        this.events = [];
        this.timelineEventIds = new Set();
        this.referencedEvents = new Map();
        this.profilePubkey = null;
        this.replyTarget = null;
        this.threadRootId = null;
        this.defaultComposePlaceholder = "";
        this.publishInFlight = false;
    }

    init() {
        this._cacheDom();
        this.defaultComposePlaceholder = this.dom.inputs.compose?.getAttribute("placeholder") ?? "";
        this.settingsHandler = new SettingsUIHandler(this.dom, this.storage, this.client, this);

        this.settingsHandler.syncComposerSide();
        this._setupListeners();
        this.settingsHandler.updateRelayList();
        this.settingsHandler.updateNgList();
        this.settingsHandler.updateBlockedPubkeyList();
    }

    _cacheDom() {
        const $ = (id) => document.getElementById(id);

        this.dom = {
            main: $("appMain"),
            composerResizeHandle: $("composerResizeHandle"),
            timeline: $("timeline"),
            profilePage: $("profilePage"),
            profileTimeline: $("profileTimeline"),
            panels: {
                settings: $("settingsPanel"),
                backdrop: $("menuBackdrop"),
            },
            buttons: {
                titleHome: $("appTitle"),
                publish: $("btnPublish"),
                clearCompose: $("btnClearCompose"),
                openMenu: $("btnMenu"),
                closeMenu: $("btnCloseMenu"),
                addRelay: $("btnAddRelay"),
                saveRelays: $("btnSaveRelays"),
                addNg: $("btnAddNgWord"),
                saveNg: $("btnSaveNgWords"),
                addBlockedPubkey: $("btnAddBlockedPubkey"),
                saveBlockedPubkeys: $("btnSaveBlockedPubkeys"),
                scrollLeft: $("scrollLeft"),
                scrollRight: $("scrollRight"),
            },
            inputs: {
                compose: $("compose"),
                relay: $("relayInput"),
                ng: $("ngWordInput"),
                blockedPubkey: $("blockedPubkeyInput"),
                composerSide: $("composerSideInput"),
                hideContentWarnings: $("hideContentWarningsInput"),
                loadExternalProfileImages: $("loadExternalProfileImagesInput"),
            },
            lists: {
                relays: $("relayList"),
                ngWords: $("ngWordList"),
                blockedPubkeys: $("blockedPubkeyList"),
            },
            counters: {
                char: $("charCount"),
            },
            profile: {
                name: $("profileName"),
                bio: $("profileBio"),
                pubkey: $("profilePubkey"),
                icon: $("profileIcon"),
                iconFallback: $("profileIconFallback"),
            },
        };
    }

    _setupListeners() {
        const btn = this.dom.buttons;

        btn.openMenu?.addEventListener("click", () => {
            this.toggleSettingsPanel(true);
            this.settingsHandler.updateRelayList({ resetDraft: true });
            this.settingsHandler.updateNgList();
            this.settingsHandler.updateBlockedPubkeyList();
            this.settingsHandler.syncContentWarningToggle();
            this.settingsHandler.syncProfileImageToggle();
            this.settingsHandler.syncComposerSide();
        });

        btn.closeMenu?.addEventListener("click", () => {
            this.toggleSettingsPanel(false);
        });

        btn.publish?.addEventListener("click", () => {
            this._handlePublish();
        });

        btn.clearCompose?.addEventListener("click", () => {
            const input = this.dom.inputs.compose;

            if (!input || this.publishInFlight) return;
            input.value = "";

    // 文字数表示とクリアボタンの状態を更新
            input.dispatchEvent(
                new Event("input", { bubbles: true })
            );

    // 返答状態も解除する
            this._clearReplyTarget();

            input.focus();
        });

        btn.titleHome?.addEventListener("click", () => {
            this.showTimeline();
        });
        
        btn.titleHome?.addEventListener("keydown", (e) => {
            if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                this.showTimeline();
            }
        });
        this.dom.profile.icon?.addEventListener("click", async () => {
            if (this.profilePubkey) await this._copyNpub(this.profilePubkey);
        });

        this.dom.profile.iconFallback?.addEventListener("click", async () => {
            if (this.profilePubkey) await this._copyNpub(this.profilePubkey);
        });

        this.settingsHandler.setupListeners();
        this._setupComposerResize();

        btn.scrollLeft?.addEventListener("click", () => {
            this._getActiveTimeline()?.scrollBy({ left: -300, behavior: "smooth" });
        });

        btn.scrollRight?.addEventListener("click", () => {
            this._getActiveTimeline()?.scrollBy({ left: 300, behavior: "smooth" });
        });

        this.dom.inputs.compose?.addEventListener("input", (e) => {
        const len = this._getVisibleContentLength(e.target.value);
        const counter = this.dom.counters.char;

        if (counter) {
            counter.textContent =
                `${len} / ${CONFIG.MAX_POST_LENGTH}`;

            counter.style.color =
                len > CONFIG.MAX_POST_LENGTH
                    ? "red"
                    : "";
        }

        const clearButton =
            this.dom.buttons.clearCompose;

            if (clearButton) {
                clearButton.disabled =
                    this.publishInFlight ||
                    !e.target.value;
            }
        });

        this.dom.inputs.compose?.addEventListener("keydown", (e) => {
            if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                e.preventDefault();
                this._handlePublish();
            }
        });

        this.dom.panels.backdrop?.addEventListener("click", () => {
            this.toggleSettingsPanel(false);
        });

        document.addEventListener("keydown", (e) => {
            if (e.key === "Escape") {
                this.toggleSettingsPanel(false);
            }
        });

        window.addEventListener("hashchange", () => this._syncRoute());
        this._syncRoute();
    }

    _setupComposerResize() {
        const handle = this.dom.composerResizeHandle;
        const sidebar = handle?.closest(".sidebar");
        if (!handle || !sidebar) return;

        const minWidth = 60;
        const maxWidth = 320;

        handle.addEventListener("pointerdown", (e) => {
            e.preventDefault();

            const startX = e.clientX;
            const startWidth = sidebar.getBoundingClientRect().width;
            const resizeDirection = this.dom.main?.dataset.composerSide === "left" ? 1 : -1;
            document.body.classList.add("is-resizing-composer");

            const onMove = (moveEvent) => {
                moveEvent.preventDefault();
                const delta = (moveEvent.clientX - startX) * resizeDirection;
                const nextWidth = Math.min(
                    Math.max(startWidth + delta, minWidth),
                    maxWidth
                );
                sidebar.style.width = `${nextWidth}px`;
            };

            const onUp = () => {
                window.removeEventListener("pointermove", onMove);
                window.removeEventListener("pointerup", onUp);
                window.removeEventListener("pointercancel", onUp);
                document.body.classList.remove("is-resizing-composer");
            };

            window.addEventListener("pointermove", onMove);
            window.addEventListener("pointerup", onUp);
            window.addEventListener("pointercancel", onUp);
        });
    }

    _getActiveTimeline() {
        return this.profilePubkey ? this.dom.profileTimeline : this.dom.timeline;
    }

    _compareEvents(a, b) {
        if ((a?.created_at ?? 0) !== (b?.created_at ?? 0)) {
            return (a?.created_at ?? 0) - (b?.created_at ?? 0);
        }
        return String(a?.id ?? "").localeCompare(String(b?.id ?? ""));
    }

    _captureScrollState(view) {
        if (!view) return null;
        return {
            atRight: view.scrollLeft >= view.scrollWidth - view.clientWidth - 10,
            prevWidth: view.scrollWidth,
        };
    }

    _restoreScrollState(view, state) {
        if (!view || !state) return;
        const newWidth = view.scrollWidth;

        if (state.atRight) {
            view.scrollLeft = newWidth - view.clientWidth;
        } else {
            view.scrollLeft += newWidth - state.prevWidth;
        }
    }

    _scrollTimelineToLatest() {
        const timeline = this.dom.timeline;
        if (!timeline) return;

        requestAnimationFrame(() => {
            timeline.scrollLeft = timeline.scrollWidth - timeline.clientWidth;
        });
    }
    
    toggleSettingsPanel(open) {
        const panel = this.dom.panels.settings;
        const backdrop = this.dom.panels.backdrop;
        const button = this.dom.buttons.openMenu;
        if (!panel || !backdrop) return;

        panel.classList.toggle("is-open", open);
        backdrop.classList.toggle("is-open", open);
        panel.setAttribute("aria-hidden", String(!open));
        backdrop.setAttribute("aria-hidden", String(!open));
        button?.setAttribute("aria-expanded", String(open));
        document.body.style.overflow = open ? "hidden" : "";
    }

    async _handlePublish() {
        if (this.publishInFlight) return;

        const input = this.dom.inputs.compose;
        const content = input?.value?.trim();

        if (!content) {
            alert(UI_STRINGS.EMPTY_POST);
            return;
        }

        if (
            this._getVisibleContentLength(content) >
            CONFIG.MAX_POST_LENGTH
        ) {
            alert(UI_STRINGS.INVALID_CONTENT);
            return;
        }

        const publishButton = this.dom.buttons.publish;
        const clearButton = this.dom.buttons.clearCompose;

        this.publishInFlight = true;

        if (publishButton) {
            publishButton.disabled = true;
        }

        if (clearButton) {
            clearButton.disabled = true;
        }

        try {
            const quoteRefs = EventReference.extractFromText(
                content,
                CONFIG.MAX_QUOTE_REFERENCES_PER_EVENT
            );

            const quoteTags = quoteRefs.map((ref) => [
                "q",
                ref.id,
                ref.relays?.[0] ?? "",
                ref.author ?? "",
            ]);

            const replyTags = this.replyTarget
                ? EventReference.buildReplyTags(this.replyTarget)
                : [];

            const event = await this.client.publish(
                content,
                [...replyTags, ...quoteTags]
            );

            this.renderEvent(event);
            this._clearReplyTarget();

            input.value = "";

            if (this.dom.counters.char) {
                this.dom.counters.char.textContent =
                    `0 / ${CONFIG.MAX_POST_LENGTH}`;
                this.dom.counters.char.style.color = "";
            }
        } catch (err) {
            alert(err.message);
        } finally {
            this.publishInFlight = false;

            if (publishButton) {
                publishButton.disabled = false;
            }

            if (clearButton) {
                clearButton.disabled = !input?.value;
            }
        }
    }

    bufferEvent(event, { profile = false } = {}) {
        if (this.eventBuffer.length >= CONFIG.MAX_EVENT_BUFFER_SIZE) this.eventBuffer.shift();
        this.eventBuffer.push({ event, profile });
        this._scheduleBufferFlush();
    }

    bufferProfileRefresh(pubkey) {
        this.profileRefreshQueue.add(pubkey);
        if (this.profileRefreshQueue.size > CONFIG.MAX_PROFILE_CACHE) {
            this.profileRefreshQueue.delete(this.profileRefreshQueue.values().next().value);
        }
        this._scheduleBufferFlush();
    }

    _scheduleBufferFlush() {
        if (this.bufferTimer) return;

        this.bufferTimer = setTimeout(() => this._flushBuffer(), CONFIG.EVENT_BUFFER_FLUSH_TIME_MS);
    }

    _flushBuffer() {
        clearTimeout(this.bufferTimer);
        this.bufferTimer = null;
        const batch = this.eventBuffer;
        this.eventBuffer = [];
        const redraw = this.referencedEventsDirty;
        this.referencedEventsDirty = false;

        const timelineView = this.dom.timeline;
        const timelineState = this._captureScrollState(timelineView);

        batch.sort((a, b) => this._compareEvents(a.event, b.event));
        for (const { event, profile } of batch) {
            if (profile) this.renderProfileEvent(event);
            else this.renderEvent(event);
        }
        this._restoreScrollState(timelineView, timelineState);
        if (redraw) this.rerenderTimelines({ preserveScroll: true });
        for (const pubkey of this.profileRefreshQueue) this.refreshProfileData(pubkey);
        this.profileRefreshQueue.clear();
    }

    _storeEvent(ev) {
        if (!ev?.id) return false;

        if (!this.events.some((item) => item.id === ev.id)) {
            this.events.push(ev);
            this.events.sort((a, b) => this._compareEvents(a, b));
            this._trimStoredEvents();
        }

        return this.events.some((item) => item.id === ev.id);
    }

    _trimStoredEvents() {
        if (this.events.length <= CONFIG.MAX_STORED_EVENTS) return;

        const removedEvents = this.events.splice(0, this.events.length - CONFIG.MAX_STORED_EVENTS);
        removedEvents.forEach((event) => {
            this.timelineEventIds.delete(event.id);
            this._removeRenderedEvent(event.id);
        });
    }

    _removeRenderedEvent(id) {
        if (!id) return;

        [this.dom.timeline, this.dom.profileTimeline].forEach((view) => {
            view?.querySelector(`[data-id="${CSS.escape(id)}"]`)?.remove();
        });
    }

    renderEvent(ev) {
        if (!ev?.id) return;

        if (!this._storeEvent(ev)) return;
        this.timelineEventIds.add(ev.id);

        if (this._shouldHideEvent(ev)) return;
        if (this.threadRootId && !this._isEventInThread(ev, this.threadRootId)) return;
        this._renderEventInto(this.dom.timeline, ev);

        if (this.profilePubkey && ev.pubkey === this.profilePubkey) {
            this._renderProfileEvent(ev);
        }
    }

    storeProfileEvent(ev) {
        if (!ev?.id) return;

        if (!this._storeEvent(ev)) return;
        this.client.requestProfiles([ev.pubkey]);

        if (this.profilePubkey && ev.pubkey === this.profilePubkey && !this._shouldHideEvent(ev)) {
            this._renderProfileEvent(ev);
        }
    }

    renderProfileEvent(ev) {
        this.storeProfileEvent(ev);
    }

    storeReferencedEvent(event) {
        if (!event?.id || this.referencedEvents.has(event.id)) return;

        this.referencedEvents.set(event.id, event);
        this._trimReferencedEvents();
        this.client.requestProfiles([event.pubkey]);
        this.referencedEventsDirty = true;
        this._scheduleBufferFlush();
    }

    _trimReferencedEvents() {
        while (this.referencedEvents.size > CONFIG.MAX_REFERENCED_EVENTS) {
            this.referencedEvents.delete(this.referencedEvents.keys().next().value);
        }
    }
    
    rerenderTimelines({ preserveScroll = false } = {}) {
        const timeline = this.dom.timeline;
        const scrollLeft = timeline?.scrollLeft;
        const atLatest = this._captureScrollState(timeline)?.atRight;
        const restore = () => {
            if (timeline && preserveScroll && !atLatest) timeline.scrollLeft = scrollLeft;
            else this._scrollTimelineToLatest();
        };
        if (this.dom.timeline) {
            this.dom.timeline.innerHTML = "";
        }

        const visibleEvents = this.events.filter((event) => !this._shouldHideEvent(event));
        this._renderProfileTimeline(visibleEvents);

        if (this.threadRootId) {
            this._getAllKnownEvents()
                .filter((event) => !this._shouldHideEvent(event))
                .filter((event) => this._isEventInThread(event, this.threadRootId))
                .sort((a, b) => this._compareEvents(a, b))
                .forEach((event) => this._renderEventInto(this.dom.timeline, event));
            restore();
            return;
        }

        visibleEvents
            .filter((event) => this.timelineEventIds.has(event.id))
            .forEach((event) => {
                this._renderEventInto(this.dom.timeline, event);
            });

        restore();
    }

    _captureProfileScroll(view) {
        const { scrollLeft = 0, scrollWidth = 0, clientWidth = 0 } = view;
        if (scrollLeft >= scrollWidth - clientWidth - 10) return { atRight: true };

        const viewportLeft = view.getBoundingClientRect().left;
        for (const card of view.children) {
            const rect = card.getBoundingClientRect();
            if (rect.right > viewportLeft) {
                return { scrollLeft, cardId: card.dataset.id, offset: rect.left - viewportLeft };
            }
        }
        return { scrollLeft };
    }

    _restoreProfileScroll(view, state) {
        if (state.atRight) {
            view.scrollLeft = view.scrollWidth ?? 0;
            return;
        }

        const card = state.cardId ? view.querySelector(`[data-id="${CSS.escape(state.cardId)}"]`) : null;
        if (card) {
            const offset = card.getBoundingClientRect().left - view.getBoundingClientRect().left;
            view.scrollLeft += offset - state.offset;
        } else {
            view.scrollLeft = state.scrollLeft;
        }
    }

    _renderProfileEvent(event) {
        const view = this.dom.profileTimeline;
        if (!view) return;

        const scrollState = this._captureProfileScroll(view);
        this._renderEventInto(view, event);
        this._restoreProfileScroll(view, scrollState);
    }

    _renderProfileTimeline(events, { openAtLatest = false } = {}) {
        const view = this.dom.profileTimeline;
        if (!view) return;

        const scrollState = openAtLatest ? { atRight: true } : this._captureProfileScroll(view);
        view.innerHTML = "";
        if (this.profilePubkey) {
            events
                .filter((event) => event.pubkey === this.profilePubkey)
                .forEach((event) => this._renderEventInto(view, event));
        }
        this._restoreProfileScroll(view, scrollState);
    }

    _isMutedEvent(event) {
        const { validator } = this.client;
        return Boolean(
            validator?.isPubkeyBlocked(event.pubkey) ||
            (event.kind === NOSTR_KINDS.TEXT && validator?.isContentInvalid(event.content))
        );
    }

    _shouldHideEvent(event) {
        if (this._isMutedEvent(event)) return true;
        if (this.storage.getHideContentWarnings() && this.client.validator?.isContentWarning(event)) {
            return true;
        }
        if (event.kind !== NOSTR_KINDS.REPOST) return false;

        const known = this._findKnownEvent(EventReference.getRepostTargetId(event));
        const target = this.client.getRepostTarget(event, known);
        return target ? this._isMutedEvent(target) : Boolean(known || event.content.trim());
    }
    
    _renderEventInto(view, ev) {
        if (!view || view.querySelector(`[data-id="${CSS.escape(ev.id)}"]`)) return;

        const el = document.createElement("div");
        el.className = "note";
        el.dataset.id = ev.id;
        el.dataset.pubkey = ev.pubkey ?? "";
        el.dataset.createdAt = String(ev.created_at);

        const reacted = this.client.reactedEventIds.has(ev.id);
        const repostTarget = ev.kind === NOSTR_KINDS.REPOST ? this._getRepostTarget(ev) : ev;
        const reposted = Boolean(repostTarget && this.client.repostedEventIds.has(repostTarget.id));
        const profile = this.profiles.getProfile(ev.pubkey ?? "");
        const embeddedEvent = this._getEmbeddedEvent(ev, repostTarget);
        const threadTarget = ev.kind === NOSTR_KINDS.TEXT ? ev : embeddedEvent;
        const replyRef = EventReference.getReplyParent(ev);
        const rootRef = EventReference.getReplyRoot(ev);
        const quoteRefs = ev.kind === NOSTR_KINDS.REPOST ?
            (repostTarget ? [] : EventReference.getEventTagReferences(ev).slice(0, 1)) :
            EventReference.getQuoteReferences(ev);
        const replyEvent = replyRef ? this._findKnownEvent(replyRef.id) : null;
        const requestedRefs = [...quoteRefs, replyRef, rootRef]
            .filter(Boolean)
            .filter((ref) => !this._findKnownEvent(ref.id))
            .filter((ref, index, refs) => refs.findIndex((item) => item.id === ref.id) === index)
            .slice(0, CONFIG.MAX_EVENT_REFERENCE_REQUEST_IDS);
        if (requestedRefs.length > 0) {
            this.client.requestEvents(requestedRefs.map((ref) => ref.id));
        }
        const content = this._formatContent(this._getDisplayContent(ev), { stripReferences: Boolean(embeddedEvent) });
        const body = threadTarget
            ? `<button class="content note-thread-trigger" type="button" title="会話を表示">${content}</button>`
            : `<div class="content">${content}</div>`;
        el.innerHTML = `
            ${replyRef ? this._renderReplyContext(replyEvent, replyRef) : ""}
            ${body}
            ${embeddedEvent ? this._renderEmbeddedEvent(embeddedEvent) : ""}
            <div class="meta">
                <button class="author author-link" type="button">${this._escape(profile.displayName)}</button>
                <span class="pubkey">🔑${this._escape(this._formatNpub(ev.pubkey ?? "").short)}</span>
                <span class="time">${this._escape(this._formatTimestamp(ev.created_at))}</span>
            </div>
            <div class="note-actions">
                ${this._renderNoteAction("reaction", reacted)}
                ${this._renderNoteAction("reply")}
                ${this._renderNoteAction("quote")}
                ${this._renderNoteAction("repost", reposted)}
            </div>
        `;

        el.querySelector(".author-link").onclick = () => {
            this.showProfile(ev.pubkey ?? "");
        };

        el.querySelector(".pubkey").onclick = async () => {
            await this._copyNpub(ev.pubkey ?? "");
        };

        el.querySelector(".btn-reaction").onclick = async (e) => {
            const button = e.currentTarget;

            if (button.disabled) return;

            // awaitより前に無効化
            button.disabled = true;

            try {
                await this.client.sendReaction(ev);
                this._completeNoteAction(ev.id, "reaction");
            } catch (err) {
                // 失敗した場合だけ再操作可能にする
                button.disabled = false;
                alert(err.message);
            }
        };
        
        el.querySelector(".btn-quote").onclick = () => {
            this._insertQuoteReference(ev);
        };

        const replyButton = el.querySelector(".btn-reply");
        replyButton.disabled = !threadTarget;
        replyButton.onclick = () => this._setReplyTarget(threadTarget);
        this._enableNoteThreadTap(el, threadTarget);

        el.querySelector(".btn-repost").onclick = async (e) => {
            const button = e.currentTarget;

            if (button.disabled) return;

            button.disabled = true;

            try {
                const repostEvent =
                    await this.client.sendRepost(repostTarget ?? ev);

                if (repostEvent) {
                    this.renderEvent(repostEvent);
                }

                this._completeNoteAction(ev.id, "repost");
            } catch (err) {
                button.disabled = false;
                alert(err.message);
            }
        };
        
        const insertBefore = [...view.querySelectorAll(".note")].find((node) =>
            this._compareEvents({
                created_at: Number(node.dataset.createdAt || 0),
                id: node.dataset.id,
            }, ev) > 0
        );

        if (insertBefore) {
            view.insertBefore(el, insertBefore);
        } else {
            view.appendChild(el);
        }
    }

    _enableNoteThreadTap(card, threadTarget) {
        if (!threadTarget) return;

        const opener = card.querySelector(".note-thread-trigger");
        card.classList.add("note-opens-thread");
        card.addEventListener("click", (event) => {
            if (event.defaultPrevented) return;
            const control = event.target.closest?.("button, a, .pubkey");
            if (control && control !== opener) return;

            if (event.detail > 0) {
                const selection = card.ownerDocument.getSelection();
                if (selection && !selection.isCollapsed &&
                    (card.contains(selection.anchorNode) || card.contains(selection.focusNode))) return;
            }

            this.showThread(threadTarget);
        });
    }

    _renderNoteAction(action, isComplete = false) {
        const labels = NOTE_ACTION_LABELS[action];
        const label = isComplete ? labels.completed : labels.label;
        return `<button class="btn-${action}" type="button" aria-label="${label}" title="${label}" ${isComplete ? "data-complete disabled" : ""}>
            <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><use href="#note-icon-${action}"></use></svg>
        </button>`;
    }

    _completeNoteAction(eventId, action) {
        const label = NOTE_ACTION_LABELS[action].completed;
        const selector = `[data-id="${CSS.escape(eventId)}"] .btn-${action}`;
        for (const view of [this.dom.timeline, this.dom.profileTimeline]) {
            const button = view?.querySelector(selector);
            if (!button) continue;
            button.disabled = true;
            button.dataset.complete = "";
            button.setAttribute("aria-label", label);
            button.title = label;
        }
    }

    _insertQuoteReference(event) {
        const input = this.dom.inputs.compose;
        if (!input || !event?.id) return;

        const nevent = EventReference.toNevent(event);
        if (!nevent) return;
        const reference = `nostr:${nevent}`;
        const separator = input.value.trim() ? "\n" : "";

        input.value = `${input.value}${separator}${reference}`;
        input.focus();
        input.dispatchEvent(new Event("input", { bubbles: true }));
    }

    _setReplyTarget(event) {
        if (event?.kind !== NOSTR_KINDS.TEXT || !event.id) return;

        this.replyTarget = event;
        const profile = this.profiles.getProfile(event.pubkey ?? "");
        if (this.dom.inputs.compose) {
            this.dom.inputs.compose.placeholder = `返答先: ${profile.displayName}`;
            this.dom.inputs.compose.focus();
        }
        if (this.dom.buttons.publish) {
            this.dom.buttons.publish.textContent = "返答";
        }
    }

    _clearReplyTarget() {
        this.replyTarget = null;
        if (this.dom.inputs.compose) {
            this.dom.inputs.compose.placeholder = this.defaultComposePlaceholder;
        }
        if (this.dom.buttons.publish) {
            this.dom.buttons.publish.textContent = "投稿";
        }
    }

    _findKnownEvent(id) {
        if (!id) return null;
        return this.events.find((event) => event.id === id) ?? this.referencedEvents.get(id) ?? null;
    }

    _getAllKnownEvents() {
        const byId = new Map();
        this.events.forEach((event) => byId.set(event.id, event));
        this.referencedEvents.forEach((event, id) => byId.set(id, event));
        return [...byId.values()];
    }

    _isEventInThread(event, rootId) {
        if (!event?.id || !rootId) return false;
        if (event.id === rootId) return true;

        const rootRef = EventReference.getReplyRoot(event);
        if (rootRef?.id === rootId) {
            return true;
        }

        return EventReference.hasEventReference(
            event,
            rootId
        );
    }

    _renderReplyContext(event, ref) {
        if (!ref?.id) return "";

        if (!event) {
            return `<div class="reply-context">返信先を取得中</div>`;
        }

        if (this._shouldHideEvent(event)) return "";

        return `
            <div class="reply-context">
                <span>返信先</span>
                ${this._renderEmbeddedEvent(event)}
            </div>
        `;
    }

    _getVisibleContentLength(text) {
        return EventReference
            .stripFromText(text)
            .length;
    }

    _getRepostTarget(event) {
        const known = this._findKnownEvent(EventReference.getRepostTargetId(event));
        return this.client.getRepostTarget(event, known);
    }

    _shouldHideEmbeddedEvent(event) {
        return !event || this._shouldHideEvent(event);
    }

    _getDisplayContent(event) {
        if (event?.kind === NOSTR_KINDS.REPOST) {
            return "再投稿";
        }

        return event?.content ?? "";
    }

    _getEmbeddedEvent(event, repostTarget = null) {
        if (event?.kind === NOSTR_KINDS.REPOST) {
            return this._shouldHideEmbeddedEvent(repostTarget) ? null : repostTarget;
        }

        const [ref] = EventReference.getQuoteReferences(event);
        const embedded = ref ? this.events.find((item) => item.id === ref.id) ?? this.referencedEvents.get(ref.id) ?? null : null;
        return embedded && !this._shouldHideEmbeddedEvent(embedded) ? embedded : null;
    }

    _renderEmbeddedEvent(event) {
        const profile = this.profiles.getProfile(event.pubkey ?? "");
        return `
            <div class="embedded-note" data-embedded-id="${this._escape(event.id ?? "")}">
                <div class="embedded-content">${this._formatContent(this._getDisplayContent(event), { stripReferences: true })}</div>
                <div class="embedded-meta">
                    <span>${this._escape(profile.displayName)}</span>
                    <span>${this._escape(this._formatTimestamp(event.created_at))}</span>
                </div>
            </div>
        `;
    }

    showThread(event) {
        if (event?.kind !== NOSTR_KINDS.TEXT) return;

        const rootRef =
            EventReference.getReplyRoot(event) ??
            EventReference.fromEvent(event);

        if (!rootRef?.id || this.threadRootId === rootRef.id) return;

        if (!this._findKnownEvent(event.id)) this.storeReferencedEvent(event);

        this.threadRootId = rootRef.id;
        this.profilePubkey = null;

        this.client.stopProfileNotes();
        this.client.requestEvents([rootRef.id], { priority: true });
        this.client.requestThread(rootRef.id);

        this.dom.profilePage.hidden = true;
        this.dom.profilePage.setAttribute(
            "aria-hidden",
            "true"
        );

        this.dom.timeline.style.display = "flex";
        this.refreshProfilePicture();
        this.rerenderTimelines();
    }

    showProfile(pubkey) {
        if (!pubkey) return;

        const nextHash = `#profile/${encodeURIComponent(pubkey)}`;
        if (window.location.hash !== nextHash) {
            window.location.hash = nextHash;
            return;
        }

        this.updateProfile(pubkey);
    }

    updateProfile(pubkey) {
        if (!pubkey) return;

        this.threadRootId = null;
        this.profilePubkey = pubkey;
        this.client.requestProfiles([pubkey], { priority: true });
        this.client.requestProfileNotes(pubkey);

        this.dom.timeline.style.display = "none";
        this.dom.profilePage.hidden = false;
        this.dom.profilePage.setAttribute("aria-hidden", "false");

        this._renderProfileDetails(pubkey);
        const visibleEvents = this.events.filter((event) =>
            event.pubkey === pubkey && !this._shouldHideEvent(event)
        );
        this._renderProfileTimeline(visibleEvents, { openAtLatest: true });
    }

    _renderProfileDetails(pubkey) {
        const profile = this.profiles.getProfile(pubkey);
        this.dom.profile.name.textContent = (profile.displayName || "").slice(0, 8);
        this.dom.profile.bio.textContent = profile.about || "";
        this.dom.profile.pubkey.textContent = this._formatNpub(pubkey).npub;
        this.refreshProfilePicture();
    }

    refreshProfilePicture() {
        const icon = this.dom.profile?.icon;
        const fallback = this.dom.profile?.iconFallback;
        if (!icon || !fallback) return;

        const profile = this.profilePubkey ? this.profiles.getProfile(this.profilePubkey) : null;
        const url = profile && this.storage.getLoadExternalProfileImages() ?
            normalizeProfilePictureUrl(profile.picture) : "";
        fallback.textContent = profile?.displayName?.[0]?.toUpperCase() ?? "?";
        const current = icon.getAttribute("src");
        if (url && current === url) return;

        icon.onload = null;
        icon.onerror = null;
        icon.removeAttribute("src");
        icon.hidden = true;
        fallback.hidden = false;
        if (!url) return;

        icon.referrerPolicy = "no-referrer";
        icon.onload = () => {
            if (icon.getAttribute("src") !== url) return;
            icon.hidden = false;
            fallback.hidden = true;
        };
        icon.onerror = () => {
            if (icon.getAttribute("src") !== url) return;
            icon.hidden = true;
            fallback.hidden = false;
        };
        icon.src = url;
    }

    showTimeline() {
        this.client.stopProfileNotes();
        this.profilePubkey = null;
        this.threadRootId = null;
        this.dom.profilePage.hidden = true;
        this.dom.profilePage.setAttribute("aria-hidden", "true");
        this.dom.timeline.style.display = "flex";
        this.refreshProfilePicture();
        this.rerenderTimelines();
        this._scrollTimelineToLatest();

        if (window.location.hash) {
            history.replaceState(null, "", `${window.location.pathname}${window.location.search}`);
        }
    }

    refreshProfileData(pubkey) {
        if (!pubkey) return;

        const profile = this.profiles.getProfile(pubkey);
        document.querySelectorAll(`.note[data-pubkey="${CSS.escape(pubkey)}"]`).forEach((note) => {
            const author = note.querySelector(".author-link");
            if (author) author.textContent = profile.displayName || "";
        });

        if (this.profilePubkey === pubkey) {
            this._renderProfileDetails(pubkey);
        }
    }

    _syncRoute() {
        const match = window.location.hash.match(/^#profile\/(.+)$/);
        if (!match) {
            this.showTimeline();
            return;
        }

        try {
            this.updateProfile(decodeURIComponent(match[1]));
        } catch {
            this.showTimeline();
        }
    }

    _formatTimestamp(timestamp) {
        return new Date(timestamp * 1000).toLocaleString("ja-JP");
    }

    _formatNpub(pubkey) {
        try {
            return NostrCodec.formatShortNpub(pubkey);
        } catch {
            const value = String(pubkey ?? "");
            return {
                npub: value,
                short: value ? `${value.slice(0, 6)}...${value.slice(-6)}` : "",
            };
        }
    }

    async _copyNpub(pubkey) {
        try {
            const { npub } = this._formatNpub(pubkey);
            if (!npub) throw new Error("Missing npub.");
            await navigator.clipboard.writeText(npub);
            alert(UI_STRINGS.COPY_NPUB_SUCCESS);
        } catch {
            alert(UI_STRINGS.COPY_NPUB_FAILED);
        }
    }

    _escape(str) {
        if (typeof str !== "string") return "";
        return str.replace(/[&<>"']/g, (char) => ({
            "&": "&amp;",
            "<": "&lt;",
            ">": "&gt;",
            "\"": "&quot;",
            "'": "&#39;",
        }[char]));
    }

    _formatContent(text, { stripReferences = false } = {}) {
        const value = stripReferences
            ? EventReference.stripFromText(text)
            : text;

        const safe = this._escape(value);

        return safe
            .replace(
                /▽地震情報/g,
                '<span class="alert-eew">▽地震情報</span>'
            )
            .replace(/\n/g, "<br>");
        }
}
