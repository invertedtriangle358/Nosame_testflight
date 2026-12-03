import { CONFIG, NOSTR_KINDS, UI_STRINGS } from "./config.js";
import { EventReference } from "./event-reference.js";

export class NostrClient {
    constructor(storage, validator) {
        this.storage = storage;
        this.validator = validator;

        this.sockets = [];
        this.subId = null;
        this.profileNotesSubId = null;
        this.activeProfileNotesSubId = null;
        this.profileNotesPubkey = null;
        this.profileReqSerial = 0;
        this.oneShotSubscriptionFilters = new Map();
        this.oneShotSubscriptionQueue = [];
        this.pendingOneShotKeys = new Set();
        this.seenEventIds = new Set();
        this.seenProfileEventIds = new Set();
        this.reactedEventIds = new Set();
        this.repostedEventIds = new Set();
        this.reconnectAttempts = new Map();
        this.reconnectTimers = new Map();
        this.requestedProfilePubkeys = new Map();
        this.requestedReferencedEventIds = new Map();

        this.pendingEventAcks = new Map();
        this.pendingReactionSends = new Map();
        this.pendingRepostSends = new Map();

        this.onEventCallback = null;
        this.onProfileEventCallback = null;
        this.onReferencedEventCallback = null;
        this.onMetadataCallback = null;
        this.onStatusCallback = null;
    }

    _createSocket(url) {
        const ws = new WebSocket(url);
        ws._relayUrl = url;
        ws._intentionalClose = false;
        this._attachSocketListeners(ws);
        return ws;
    }

    _attachSocketListeners(ws) {
        ws.onopen = () => {
            console.log("Relay connected:", ws._relayUrl);
            this.reconnectAttempts.delete(ws._relayUrl);
            this._clearReconnectTimer(ws._relayUrl);
            this._notifyStatus();

            if (this.subId) {
                this._sendTextSubscription(ws);
            }

            if (this.profileNotesPubkey) {
                this._sendProfileNotesSubscription(ws);
            }

            this._drainOneShotSubscriptionQueue();
        };

        ws.onclose = () => {
            console.log("Relay disconnected:", ws._relayUrl);

            // ACKを返す前に切断されたリレーを失敗として記録
            this._recordRelayDisconnect(ws._relayUrl);
            for (const subId of this.oneShotSubscriptionFilters.keys()) {
                this._finishOneShotOnSocket(subId, ws);
            }
            this._drainOneShotSubscriptionQueue();

            this._notifyStatus();

            if (ws._intentionalClose) {
                this.reconnectAttempts.delete(ws._relayUrl);
                this._clearReconnectTimer(ws._relayUrl);
                return;
            }

            this._scheduleReconnect(ws._relayUrl);
        };

        ws.onerror = (err) => {
            console.error("Relay error:", ws._relayUrl, err);
            ws.close();
        };

        // リレーからEVENT・OK・EOSEを受信するために必須
        ws.onmessage = (ev) => {
            this._handleMessage(ev, ws);
        };
    }

    _notifyStatus() {
        this.onStatusCallback?.();
    }

    connect() {
        this._rejectAllPendingEventAcks(
            new Error(UI_STRINGS.EVENT_ACK_ABORTED)
        );

        this._requeueOneShotSubscriptions();
        this._clearReconnectTimers();
        this.reconnectAttempts.clear();
        this._clearRequestCaches();

        const oldSockets = this.sockets;
        this.sockets = [];
        oldSockets.forEach((ws) => {
            ws._intentionalClose = true;
            ws.close();
        });

        this.storage.getRelays().forEach((url) => {
            try {
                this.sockets.push(this._createSocket(url));
            } catch (err) {
                console.error("Failed to create relay socket:", url, err);
            }
        });
    }

    _requeueOneShotSubscriptions() {
        const interrupted = [];
        for (const { request, timer } of this.oneShotSubscriptionFilters.values()) {
            clearTimeout(timer);
            interrupted.push(request);
        }
        this.oneShotSubscriptionFilters.clear();
        this.oneShotSubscriptionQueue = [...interrupted, ...this.oneShotSubscriptionQueue];
    }

    _clearRequestCaches() {
        this.requestedProfilePubkeys.clear();
        this.requestedReferencedEventIds.clear();
    }

    _clearReconnectTimer(url) {
        const timer = this.reconnectTimers.get(url);
        if (!timer) return;

        clearTimeout(timer);
        this.reconnectTimers.delete(url);
    }

    _clearReconnectTimers() {
        this.reconnectTimers.forEach((timer) => clearTimeout(timer));
        this.reconnectTimers.clear();
    }

    _scheduleReconnect(url) {
        if (!this.storage.getRelays().includes(url)) return;
        if (this.reconnectTimers.has(url)) return;

        const attempts = this.reconnectAttempts.get(url) ?? 0;
        const delay = Math.min(
            CONFIG.RECONNECT_BASE_DELAY_MS * (2 ** attempts),
            CONFIG.RECONNECT_MAX_DELAY_MS
        );

        this.reconnectAttempts.set(url, attempts + 1);
        const timer = setTimeout(() => {
            this.reconnectTimers.delete(url);
            this._reconnect(url);
        }, delay);
        this.reconnectTimers.set(url, timer);
    }

    _reconnect(url) {
        if (!this.storage.getRelays().includes(url)) return;

        const alreadyOpen = this.sockets.some(
            (socket) =>
                socket._relayUrl === url &&
                (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)
        );
        if (alreadyOpen) return;

        this.sockets = this.sockets.filter((socket) => socket._relayUrl !== url);
        console.log("Reconnecting relay:", url);
        this._clearRequestCaches();

        try {
            this.sockets.push(this._createSocket(url));
        } catch (err) {
            console.error("Failed to reconnect relay:", url, err);
        }
    }

    getRelayStatus(url) {
        const normalize = (value) => value.replace(/\/+$/, "");
        const ws = this.sockets.find((socket) => normalize(socket._relayUrl) === normalize(url));
        return ws?.readyState === WebSocket.OPEN;
    }

    startSubscription() {
        this.subId = `sub-${Math.random().toString(36).slice(2, 8)}`;
        this.seenEventIds.clear();
        this.sockets.forEach((ws) => this._sendTextSubscription(ws));
    }

    _sendTextSubscription(ws) {
        if (ws.readyState !== WebSocket.OPEN) return;

        ws.send(JSON.stringify([
            "REQ",
            this.subId,
            {
                kinds: [NOSTR_KINDS.TEXT, NOSTR_KINDS.REPOST],
                limit: CONFIG.NOSTR_REQ_LIMIT,
                since: Math.floor(Date.now() / 1000) - CONFIG.NOSTR_REQ_SINCE_SECONDS_AGO,
            },
        ]));
    }

    _isHexPubkey(value) {
        return typeof value === "string" && /^[0-9a-f]{64}$/i.test(value);
    }

    requestProfiles(pubkeys) {
        this._queueOneShotRequests("profile", pubkeys, {
            chunkSize: CONFIG.PROFILE_REQUEST_CHUNK_SIZE,
            cache: this.requestedProfilePubkeys,
            cacheLimit: CONFIG.PROFILE_REQUEST_CACHE_LIMIT,
        });
    }

    _isRecentlyRequested(cache, key) {
        const requestedAt = cache.get(key);
        if (!requestedAt) return false;

        if (Date.now() - requestedAt > CONFIG.REQUEST_CACHE_TTL_MS) {
            cache.delete(key);
            return false;
        }

        return true;
    }

    _rememberRequest(cache, key) {
        cache.set(key, Date.now());
    }

    _trimCacheMap(map, limit) {
        while (map.size > limit) {
            map.delete(map.keys().next().value);
        }
    }

    _queueOneShotRequests(type, values, {
        chunkSize = 1,
        maxRequests = Infinity,
        cache = null,
        cacheLimit = 0,
    } = {}) {
        if (!Array.isArray(values)) return;

        const keys = [...new Set(
            values.filter(EventReference.isHexId).map((key) => key.toLowerCase())
        )].filter((key) =>
            !this.pendingOneShotKeys.has(`${type}:${key}`) &&
            (!cache || !this._isRecentlyRequested(cache, key))
        ).slice(0, maxRequests);

        for (const key of keys) {
            // Batch adjacent requests of the same type while preserving queue order.
            const last = this.oneShotSubscriptionQueue.at(-1);
            if (last?.type === type && last.keys.length < chunkSize) {
                last.keys.push(key);
            } else {
                this.oneShotSubscriptionQueue.push({ type, keys: [key], cache, cacheLimit });
            }
            this.pendingOneShotKeys.add(`${type}:${key}`);
        }
        this._drainOneShotSubscriptionQueue();
    }

    _drainOneShotSubscriptionQueue() {
        if (this.oneShotSubscriptionQueue.length === 0) return;
        const sockets = this.sockets.filter((ws) => ws.readyState === WebSocket.OPEN);
        if (sockets.length === 0) return;

        while (
            this.oneShotSubscriptionQueue.length > 0 &&
            this.oneShotSubscriptionFilters.size < CONFIG.MAX_ONE_SHOT_SUBSCRIPTIONS
        ) {
            this._startOneShotSubscription(this.oneShotSubscriptionQueue.shift(), sockets);
        }
    }

    _startOneShotSubscription(request, sockets) {
        const { type, keys, cache, cacheLimit } = request;
        const subId = `${type}-${this.profileReqSerial += 1}`;
        const timer = setTimeout(() => {
            const subscription = this.oneShotSubscriptionFilters.get(subId);
            if (!subscription) return;
            for (const socket of subscription.sockets) {
                this._finishOneShotOnSocket(subId, socket, true);
            }
            this._drainOneShotSubscriptionQueue();
        }, CONFIG.ONE_SHOT_SUBSCRIPTION_TIMEOUT_MS);
        this.oneShotSubscriptionFilters.set(subId, { request, sockets: new Set(sockets), timer });

        const data = JSON.stringify(["REQ", subId, this._getOneShotRelayFilter(request)]);
        let sent = false;
        for (const socket of sockets) {
            try {
                socket.send(data);
                sent = true;
            } catch (err) {
                this._finishOneShotOnSocket(subId, socket);
                console.warn("Failed to send relay subscription:", socket._relayUrl, err);
            }
        }

        if (sent && cache) {
            keys.forEach((key) => this._rememberRequest(cache, key));
            this._trimCacheMap(cache, cacheLimit);
        }
    }

    _getOneShotRelayFilter({ type, keys }) {
        if (type === "profile") {
            return { kinds: [NOSTR_KINDS.METADATA], authors: keys, limit: keys.length };
        }
        if (type === "refs") {
            return { kinds: [NOSTR_KINDS.TEXT, NOSTR_KINDS.REPOST], ids: keys, limit: keys.length };
        }
        return { kinds: [NOSTR_KINDS.TEXT], "#e": keys, limit: CONFIG.THREAD_REQUEST_LIMIT };
    }

    _finishOneShotOnSocket(subId, socket, sendClose = false) {
        const subscription = this.oneShotSubscriptionFilters.get(subId);
        if (!subscription?.sockets.delete(socket)) return false;

        if (sendClose && socket.readyState === WebSocket.OPEN) {
            try {
                socket.send(JSON.stringify(["CLOSE", subId]));
            } catch (err) {
                console.warn("Failed to close relay subscription:", socket._relayUrl, err);
            }
        }

        if (subscription.sockets.size > 0) return false;

        clearTimeout(subscription.timer);
        this.oneShotSubscriptionFilters.delete(subId);
        for (const key of subscription.request.keys) {
            this.pendingOneShotKeys.delete(`${subscription.request.type}:${key}`);
        }
        return true;
    }

    requestProfileNotes(pubkey) {
        if (typeof pubkey !== "string") return;

        const normalized = pubkey.toLowerCase();
        if (!/^[0-9a-f]{64}$/i.test(normalized)) return;
        if (this.profileNotesPubkey === normalized && this.activeProfileNotesSubId) return;

        this.profileNotesPubkey = normalized;
        this.seenProfileEventIds.clear();
        const previousSubId = this.activeProfileNotesSubId;
        this.profileNotesSubId = `profile-notes-${this.profileReqSerial += 1}`;
        this.sockets.forEach((ws) => this._sendProfileNotesSubscription(ws, previousSubId));
        this.activeProfileNotesSubId = this.profileNotesSubId;
    }

    stopProfileNotes() {
        const subId = this.activeProfileNotesSubId ?? this.profileNotesSubId;
        if (subId) {
            this.sockets.forEach((ws) => {
                if (ws.readyState === WebSocket.OPEN) {
                    ws.send(JSON.stringify(["CLOSE", subId]));
                }
            });
        }

        this.profileNotesPubkey = null;
        this.profileNotesSubId = null;
        this.activeProfileNotesSubId = null;
        this.seenProfileEventIds.clear();
    }

    requestEvents(ids) {
        this._queueOneShotRequests("refs", ids, {
            chunkSize: CONFIG.REFERENCED_EVENT_REQUEST_CHUNK_SIZE,
            maxRequests: CONFIG.MAX_EVENT_REFERENCE_REQUEST_IDS,
            cache: this.requestedReferencedEventIds,
            cacheLimit: CONFIG.REFERENCED_EVENT_REQUEST_CACHE_LIMIT,
        });
    }

    _sendProfileNotesSubscription(ws, previousSubId = null) {
        if (ws.readyState !== WebSocket.OPEN) return;
        if (!this.profileNotesPubkey) return;
        if (!this.profileNotesSubId) {
            this.profileNotesSubId = `profile-notes-${this.profileReqSerial += 1}`;
        }

        if (previousSubId) {
            ws.send(JSON.stringify(["CLOSE", previousSubId]));
        }
        ws.send(JSON.stringify([
            "REQ",
            this.profileNotesSubId,
            {
                kinds: [NOSTR_KINDS.TEXT, NOSTR_KINDS.REPOST],
                authors: [this.profileNotesPubkey],
                limit: CONFIG.PROFILE_TIMELINE_LIMIT,
            },
        ]));
    }

    requestThread(rootId) {
        this._queueOneShotRequests("thread", [rootId]);
    }

    _parseVerifiedRepostContent(event) {
        const content = String(event?.content ?? "").trim();
        if (!content) return null;

        let reposted;
        try {
            reposted = JSON.parse(content);
        } catch {
            return null;
        }

        if (!this.validator.isEventContentSizeAllowed(reposted)) return null;
        if (!this.validator.isEventAuthentic(reposted)) return null;

        const targetId = EventReference.getRepostTargetId(event);
        if (targetId && reposted.id.toLowerCase() !== targetId) return null;

        return reposted;
    }

    _isTextEventAllowed(event) {
        return event.kind === NOSTR_KINDS.TEXT && !this.validator.isContentInvalid(event.content);
    }

    _isRepostEventAllowed(event) {
        if (
            event.kind !== NOSTR_KINDS.REPOST
        ) {
            return false;
        }

        if (
            !EventReference.getRepostTargetId(event)
        ) {
            return false;
        }

        const content = String(
            event.content ?? ""
        ).trim();

        if (!content) return true;

        const reposted =
            this._parseVerifiedRepostContent(event);

        if (!reposted) return false;

        if (
            this.validator.isPubkeyBlocked(
                reposted.pubkey
            )
        ) {
            return false;
        }

        if (
            reposted.kind === NOSTR_KINDS.TEXT &&
            this.validator.isContentInvalid(
                reposted.content
            )
        ) {
            return false;
        }

        return true;
    }

    _isKnownEventSubscription(subId, ws) {
        if (typeof subId !== "string") return false;
        if (subId === this.subId) return true;
        if (subId === this.activeProfileNotesSubId) return true;
        return this.oneShotSubscriptionFilters.get(subId)?.sockets.has(ws) ?? false;
    }

    _isExpectedEventForSubscription(subId, event) {
        if (subId === this.subId) {
            return true;
        }

        if (
            subId ===
            this.activeProfileNotesSubId
        ) {
            return (
                event.pubkey ===
                this.profileNotesPubkey
            );
        }

        const request = this.oneShotSubscriptionFilters.get(subId)?.request;
        if (!request) return false;

        if (request.type === "profile") {
            return (
                event.kind ===
                    NOSTR_KINDS.METADATA &&
                request.keys.includes(event.pubkey)
            );
        }

        if (request.type === "refs") {
            return request.keys.includes(
                String(event.id ?? "")
                    .toLowerCase()
            );
        }

        if (request.type === "thread") {
            const [rootId] = request.keys;

            return (
                event.id?.toLowerCase() ===
                    rootId ||
                EventReference.hasEventReference(
                    event,
                    rootId
                )
            );
        }
        return false;
    }

    _handleOkMessage(eventId, accepted, message, ws = null) {
        if (
            typeof eventId !== "string" ||
            !/^[0-9a-f]{64}$/i.test(eventId)
        ) {
            return;
        }

        this._recordEventAck(
            eventId.toLowerCase(),
            ws?._relayUrl ?? "",
            accepted === true,
            String(message ?? "")
        );
    }

    _resolveEventAck(eventId, result) {
        const pending = this.pendingEventAcks.get(eventId);
        if (!pending) return;

        clearTimeout(pending.timer);
        this.pendingEventAcks.delete(eventId);
        pending.resolve(result);
    }

    _rejectEventAck(eventId, error) {
        const pending = this.pendingEventAcks.get(eventId);
        if (!pending) return;

        clearTimeout(pending.timer);
        this.pendingEventAcks.delete(eventId);
        pending.reject(error);
    }

    _rejectAllPendingEventAcks(error) {
        [...this.pendingEventAcks.keys()]
            .forEach((eventId) => {
                this._rejectEventAck(eventId, error);
            });
    }

    _recordRelayDisconnect(relayUrl) {
        const url = relayUrl || "unknown";

        [...this.pendingEventAcks.entries()]
            .forEach(([eventId, pending]) => {
                if (!pending.expectedRelays.has(url)) return;
                if (pending.responses.has(url)) return;

                this._recordEventAck(
                    eventId,
                    url,
                    false,
                    UI_STRINGS.RELAY_DISCONNECTED_DURING_PUBLISH
                );
            });
    }

    _recordEventAck(eventId, relayUrl, accepted, message = "") {
        const pending = this.pendingEventAcks.get(eventId);
        if (!pending) return;

        const url = relayUrl || "unknown";

        // 実際にイベントを送信したリレー以外からのACKは無視
        if (!pending.expectedRelays.has(url)) return;
    
        pending.responses.set(url, {
            accepted,
            message,
        });

        // 1つでも承認されたら送信成功
        if (accepted) {
            this._resolveEventAck(eventId, {
                eventId,
                relayUrl: url,
                message,
                responses: [...pending.responses.entries()],
            });
            return;
        }

        // すべての送信先リレーから応答が返るまで待つ
        const allRelaysAnswered = [...pending.expectedRelays]
            .every((expectedUrl) => {
                return pending.responses.has(expectedUrl);
            });

        if (!allRelaysAnswered) return;

        const reason = [...pending.responses.values()]
            .map((response) => response.message)
            .find(Boolean) || UI_STRINGS.EVENT_REJECTED;

        this._rejectEventAck(eventId, new Error(reason));
    }
    
    _handleMessage(ev, ws = null) {
        try {
            if (typeof ev.data !== "string") return;
            if (ev.data.length > CONFIG.MAX_RELAY_MESSAGE_BYTES) return;

            const message = JSON.parse(ev.data);
            if (!Array.isArray(message)) return;

            const [type, subId, event] = message;

            if (type === "OK") {
                const [, eventId, accepted, relayMessage] = message;
                this._handleOkMessage(
                    eventId,
                    accepted,
                    relayMessage,
                    ws
                );
                return;
            }

            if (type === "EOSE" || type === "CLOSED") {
                if (this._finishOneShotOnSocket(subId, ws, type === "EOSE")) {
                    this._drainOneShotSubscriptionQueue();
                }
                return;
            }

            if (type !== "EVENT" || !event?.id) return;
            if (!this._isKnownEventSubscription(subId, ws)) return;
            if (!this._isExpectedEventForSubscription(subId, event)) return;
            if (!this.validator.isEventContentSizeAllowed(event)) return;

            event._relayUrl = ws?._relayUrl ?? "";

            if (!this.validator.isEventAuthentic(event)) return;

            const requestType = this.oneShotSubscriptionFilters.get(subId)?.request.type;
            if (requestType === "profile") {
                if (event.kind !== NOSTR_KINDS.METADATA) return;
                if (this.validator.isPubkeyBlocked(event.pubkey)) return;
                this.onMetadataCallback?.(event);
                return;
            }

            if (requestType === "refs") {
                if (this.validator.isPubkeyBlocked(event.pubkey)) return;
                if (!this._isTextEventAllowed(event) && !this._isRepostEventAllowed(event)) return;
                this.onReferencedEventCallback?.(event);
                return;
            }

            if (requestType === "thread") {
                if (this.validator.isPubkeyBlocked(event.pubkey)) return;
                if (!this._isTextEventAllowed(event)) return;
                this.onReferencedEventCallback?.(event);
                return;
            }

            if (typeof subId === "string" && subId.startsWith("profile-notes-")) {
                if (subId !== this.activeProfileNotesSubId) return;
                if (this.seenProfileEventIds.has(event.id)) return;
                this.seenProfileEventIds.add(event.id);
                if (this.validator.isPubkeyBlocked(event.pubkey)) return;
                if (!this._isTextEventAllowed(event) && !this._isRepostEventAllowed(event)) return;
                this.onProfileEventCallback?.(event);
                return;
            }

            if (subId !== this.subId) return;
            if (this.seenEventIds.has(event.id)) return;
            this.seenEventIds.add(event.id);
            this._trimSeenEventIds();

            if (this.validator.isPubkeyBlocked(event.pubkey)) return;
            if (!this._isTextEventAllowed(event) && !this._isRepostEventAllowed(event)) return;

            this.onEventCallback?.(event);
        } catch (err) {
            console.error("Failed to parse relay message.", err);
        }
    }

    // ✅ メモリリーク対策メソッド
    _trimSeenEventIds() {
        const MAX_EVENTS = 10000;
        const CLEANUP_SIZE = 1000;

        if (this.seenEventIds.size > MAX_EVENTS) {
            const toDelete = [...this.seenEventIds].slice(0, CLEANUP_SIZE);
            toDelete.forEach(id => this.seenEventIds.delete(id));
            console.log(`Trimmed seenEventIds: ${this.seenEventIds.size} remaining`);
        }
    }

    buildPostTags(content) {
        const tags = [];
        tags.push([
            "client",
            "Nosame"
        ]);
        const hashtags = content.match(/#[^\s#]+/g) || [];
        hashtags.forEach(tag => {
            tags.push([
                "t",
                tag.substring(1)
            ]);
        });
    const urls = content.match(/https?:\/\/[^\s)\]}>,]+/g) || [];
        urls.forEach(url => {
            tags.push([
                "r",
                url
            ]);
        });
        return tags;
    }
    
    async publish(content, extraTags = []) {
        if (this.validator.isContentInvalid(content)) {
            throw new Error(UI_STRINGS.INVALID_CONTENT);
        }

        if (!window.nostr) {
            throw new Error(UI_STRINGS.NIP07_REQUIRED);
        }

        const pubkey = await window.nostr.getPublicKey();
        if (this.validator.isPubkeyBlocked(pubkey)) {
            throw new Error(UI_STRINGS.BLOCKED_PUBKEY);
        }

        const event = {
            kind: NOSTR_KINDS.TEXT,
            content,
            created_at: Math.floor(Date.now() / 1000),
            tags: [...this.buildPostTags(content), ...extraTags],
            pubkey,
        };

        const signed = await window.nostr.signEvent(event);
        if (!this.validator.isEventAuthentic(signed)) {
            throw new Error("Invalid signed event.");
        }

        await this._broadcast(signed);
        return signed;
    }

    sendReaction(target) {
    const targetId = String(target?.id ?? "").toLowerCase();

    if (!/^[0-9a-f]{64}$/.test(targetId)) return;
    if (this.reactedEventIds.has(targetId)) return;

    return this._runSingleFlight(
        this.pendingReactionSends,
        targetId,
        () => this._sendReaction(target, targetId)
    );
}

    async _sendReaction(target, targetId) {
        if (!window.nostr) {
            throw new Error(UI_STRINGS.NIP07_REQUIRED);
        }

        const pubkey = await window.nostr.getPublicKey();

        if (this.validator.isPubkeyBlocked(pubkey)) {
            throw new Error(UI_STRINGS.BLOCKED_PUBKEY);
        }

        const event = {
            kind: NOSTR_KINDS.REACTION,
            content: "+",
            created_at: Math.floor(Date.now() / 1000),
            tags: [
                ["e", targetId],
                ["p", target.pubkey],
            ],
            pubkey,
        };

        const signed = await window.nostr.signEvent(event);

        if (!this.validator.isEventAuthentic(signed)) {
            throw new Error("Invalid signed event.");
        }

        await this._broadcast(signed);

        this.reactedEventIds.add(targetId);
        return signed;
    }

    sendRepost(target) {
        const targetId = String(target?.id ?? "").toLowerCase();

        if (!/^[0-9a-f]{64}$/.test(targetId)) return;
        if (this.repostedEventIds.has(targetId)) return;

        return this._runSingleFlight(
            this.pendingRepostSends,
            targetId,
            () => this._sendRepost(target, targetId)
        );
    }

    async _sendRepost(target, targetId) {
        if (!window.nostr) {
            throw new Error(UI_STRINGS.NIP07_REQUIRED);
        }

        if (!this.validator.isEventAuthentic(target)) {
            throw new Error("Invalid repost target.");
        }

        const pubkey = await window.nostr.getPublicKey();

        if (this.validator.isPubkeyBlocked(pubkey)) {
            throw new Error(UI_STRINGS.BLOCKED_PUBKEY);
        }

        const event = {
            kind: NOSTR_KINDS.REPOST,
            content: JSON.stringify(
                this._toRepostContentEvent(target)
            ),
            created_at: Math.floor(Date.now() / 1000),
            tags: [
                ["e", targetId, target._relayUrl ?? ""],
                ["p", target.pubkey ?? ""],
            ],
            pubkey,
        };

        if (!this.validator.isEventContentSizeAllowed(event)) {
            throw new Error(UI_STRINGS.INVALID_CONTENT);
        }

        const signed = await window.nostr.signEvent(event);

        if (!this.validator.isEventAuthentic(signed)) {
            throw new Error("Invalid signed event.");
        }

        await this._broadcast(signed);

        this.repostedEventIds.add(targetId);
        return signed;
    }

    _runSingleFlight(operationMap, key, operationFactory) {
        const pending = operationMap.get(key);

        // 同じ対象への処理が実行中なら、そのPromiseを再利用
        if (pending) return pending;

        const operation = Promise.resolve()
            .then(operationFactory);

        const tracked = operation.then(
            (result) => {
                if (operationMap.get(key) === tracked) {
                    operationMap.delete(key);
                }

                return result;
            },
            (error) => {
                if (operationMap.get(key) === tracked) {
                    operationMap.delete(key);
                }

                throw error;
            }
        );

        operationMap.set(key, tracked);
        return tracked;
    }
    
    _toRepostContentEvent(event) {
        return {
            id: event.id,
            pubkey: event.pubkey,
            created_at: event.created_at,
            kind: event.kind,
            tags: Array.isArray(event.tags) ? event.tags : [],
            content: event.content ?? "",
            sig: event.sig,
        };
    }

    _broadcast(event) {
        const eventId = String(event?.id ?? "").toLowerCase();

        if (!/^[0-9a-f]{64}$/.test(eventId)) {
            throw new Error("Invalid event id.");
        }

        // 同じイベントIDのACK待機がある場合は既存Promiseを返す
        const existing = this.pendingEventAcks.get(eventId);
        if (existing) return existing.promise;

        const data = JSON.stringify(["EVENT", event]);

        const openSockets = this.sockets.filter((ws) => {
            return ws.readyState === WebSocket.OPEN;
        });

        if (openSockets.length === 0) {
            throw new Error(UI_STRINGS.NO_RELAY);
        }

        let resolveAck;
        let rejectAck;

        const promise = new Promise((resolve, reject) => {
            resolveAck = resolve;
            rejectAck = reject;
        });

        const expectedRelays = new Set(
            openSockets.map((ws) => {
                return ws._relayUrl ?? "unknown";
            })
        );

        const timer = setTimeout(() => {
            const pending = this.pendingEventAcks.get(eventId);

            const responseMessage = pending
                ? [...pending.responses.values()]
                    .map((response) => response.message)
                    .find(Boolean)
                : "";

            this._rejectEventAck(
                eventId,
                new Error(
                    responseMessage ||
                    UI_STRINGS.EVENT_ACK_TIMEOUT
                )
            );
        }, CONFIG.EVENT_ACK_TIMEOUT_MS);

        this.pendingEventAcks.set(eventId, {
            expectedRelays,
            responses: new Map(),
            timer,
            promise,
            resolve: resolveAck,
            reject: rejectAck,
        });

        openSockets.forEach((ws) => {
        try {
            ws.send(data);
        } catch (err) {
            this._recordEventAck(
                eventId,
                ws._relayUrl ?? "",
                false,
                err instanceof Error
                    ? err.message
                    : String(err)
        );
    }
});

        return promise;
    }
}
