import { CONFIG, NOSTR_KINDS, UI_STRINGS } from "./config.js";
import { EventReference } from "./event-reference.js";
import { RelayInbox } from "./relay-inbox.js";

export class NostrClient {
    constructor(storage, validator, { now = Date.now } = {}) {
        this.storage = storage;
        this.validator = validator;
        this.now = now;
        this.inbox = new RelayInbox((data, ws) => this._processMessage(data, ws));
        this.homeSubscriptions = new WeakMap();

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
            this.inbox.drop(ws);
            this.homeSubscriptions.delete(ws);
            if (ws._intentionalClose) return;
            console.log("Relay disconnected:", ws._relayUrl);

            // ACKを返す前に切断されたリレーを失敗として記録
            this._recordRelayDisconnect(ws._relayUrl);
            for (const subId of this.oneShotSubscriptionFilters.keys()) {
                this._finishOneShotOnSocket(subId, ws);
            }
            this._drainOneShotSubscriptionQueue();

            this._notifyStatus();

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
        this.inbox.clear();
        this._clearReconnectTimers();
        this.reconnectAttempts.clear();
        this._clearRequestCaches();

        const oldSockets = this.sockets;
        this.sockets = [];
        oldSockets.forEach((ws) => {
            ws._intentionalClose = true;
            ws.close();
        });

        this.storage.getRelays().slice(0, CONFIG.MAX_RELAYS).forEach((url) => {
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
        while (this.oneShotSubscriptionQueue.length > CONFIG.MAX_ONE_SHOT_QUEUE_SIZE) {
            const index = this.oneShotSubscriptionQueue.findLastIndex((request) => !request.priority);
            const [dropped] = this.oneShotSubscriptionQueue.splice(index, 1);
            this._releaseOneShotKeys(dropped, true);
        }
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
        const previous = this.homeSubscriptions.get(ws);
        if (previous && previous.id !== this.subId) {
            ws.send(JSON.stringify(["CLOSE", previous.id]));
        }
        const since = Math.max(0, Math.floor(this.now() / 1000) - CONFIG.NOSTR_REQ_SINCE_SECONDS_AGO);
        this.homeSubscriptions.set(ws, { id: this.subId, since });

        ws.send(JSON.stringify([
            "REQ",
            this.subId,
            {
                kinds: [NOSTR_KINDS.TEXT, NOSTR_KINDS.REPOST],
                limit: CONFIG.NOSTR_REQ_LIMIT,
                since,
            },
        ]));
    }

    _isHexPubkey(value) {
        return typeof value === "string" && /^[0-9a-f]{64}$/i.test(value);
    }

    requestProfiles(pubkeys, { priority = false } = {}) {
        this._queueOneShotRequests("profile", pubkeys, {
            chunkSize: CONFIG.PROFILE_REQUEST_CHUNK_SIZE,
            cache: this.requestedProfilePubkeys,
            cacheLimit: CONFIG.PROFILE_REQUEST_CACHE_LIMIT,
            priority,
        });
    }

    _isRecentlyRequested(cache, key) {
        const requestedAt = cache.get(key);
        if (requestedAt === undefined) return false;

        if (this.now() - requestedAt > CONFIG.REQUEST_CACHE_TTL_MS) {
            cache.delete(key);
            return false;
        }

        return true;
    }

    _rememberRequest(cache, key) {
        cache.set(key, this.now());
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
        priority = false,
    } = {}) {
        if (!Array.isArray(values)) return;
        const queueLimit = CONFIG.MAX_ONE_SHOT_QUEUE_SIZE -
            (priority ? 0 : CONFIG.INTERACTIVE_ONE_SHOT_QUEUE_RESERVE);
        const keyLimit = CONFIG.MAX_PENDING_ONE_SHOT_KEYS -
            (priority ? 0 : CONFIG.INTERACTIVE_ONE_SHOT_KEY_RESERVE);
        let admitted = 0;

        // Callers supply batches derived from bounded events, or a single user selection.
        for (const value of values.slice(0, CONFIG.MAX_PENDING_ONE_SHOT_KEYS)) {
            if (admitted >= maxRequests) break;
            if (!EventReference.isHexId(value)) continue;
            const key = value.toLowerCase();
            const pendingKey = `${type}:${key}`;
            if (this.pendingOneShotKeys.has(pendingKey)) {
                if (priority) {
                    const request = this.oneShotSubscriptionQueue.find((item) =>
                        item.type === type && item.keys.includes(key));
                    if (request) request.priority = true;
                }
                continue;
            }
            if (this.pendingOneShotKeys.size >= keyLimit) break;
            if (cache && !priority && this._isRecentlyRequested(cache, key)) continue;
            const last = this.oneShotSubscriptionQueue.at(-1);
            if (last?.type === type && last.priority === priority && last.keys.length < chunkSize) {
                last.keys.push(key);
            } else {
                if (this.oneShotSubscriptionQueue.length >= queueLimit) break;
                this.oneShotSubscriptionQueue.push({ type, keys: [key], cache, cacheLimit, priority });
            }
            this.pendingOneShotKeys.add(pendingKey);
            admitted += 1;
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
            const priorityIndex = this.oneShotSubscriptionQueue.findIndex((request) => request.priority);
            const [request] = this.oneShotSubscriptionQueue.splice(Math.max(0, priorityIndex), 1);
            this._startOneShotSubscription(request, sockets);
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

    _finishOneShotOnSocket(subId, socket, sendClose = false, completed = false) {
        const subscription = this.oneShotSubscriptionFilters.get(subId);
        if (!subscription?.sockets.delete(socket)) return false;
        if (completed) subscription.completed = true;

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
        this._releaseOneShotKeys(subscription.request, !subscription.completed);
        return true;
    }

    _releaseOneShotKeys(request, clearCache) {
        for (const key of request.keys) {
            this.pendingOneShotKeys.delete(`${request.type}:${key}`);
            if (clearCache) request.cache?.delete(key);
        }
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

    requestEvents(ids, { priority = false } = {}) {
        this._queueOneShotRequests("refs", ids, {
            chunkSize: CONFIG.REFERENCED_EVENT_REQUEST_CHUNK_SIZE,
            maxRequests: CONFIG.MAX_EVENT_REFERENCE_REQUEST_IDS,
            cache: this.requestedReferencedEventIds,
            cacheLimit: CONFIG.REFERENCED_EVENT_REQUEST_CACHE_LIMIT,
            priority,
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
        this._queueOneShotRequests("thread", [rootId], { priority: true });
    }

    getRepostTarget(event, knownTarget = null) {
        if (event?.kind !== NOSTR_KINDS.REPOST) return null;
        const targetId = EventReference.getRepostTargetId(event);
        if (!targetId) return null;

        let target = knownTarget;
        if (event.content.trim()) {
            try {
                target = JSON.parse(event.content);
            } catch {
                return null;
            }
        }
        if (target?.kind !== NOSTR_KINDS.TEXT || target.id !== targetId) return null;
        const authorTag = event.tags.find((tag) => tag[0] === "p");
        if (authorTag && authorTag[1] !== target.pubkey) return null;
        return this.validator.isEventAuthentic(target) ? target : null;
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

        const reposted = this.getRepostTarget(event);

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

    _isExpectedEventForSubscription(subId, event, ws) {
        const isNote = event.kind === NOSTR_KINDS.TEXT || event.kind === NOSTR_KINDS.REPOST;
        if (subId === this.subId) {
            const subscription = this.homeSubscriptions.get(ws);
            return isNote && subscription?.id === subId && event.created_at >= subscription.since;
        }

        if (
            subId ===
            this.activeProfileNotesSubId
        ) {
            return (
                isNote && event.pubkey ===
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
            return isNote && request.keys.includes(event.id);
        }

        if (request.type === "thread") {
            const [rootId] = request.keys;

            return event.kind === NOSTR_KINDS.TEXT && (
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
            !/^[0-9a-f]{64}$/i.test(eventId) ||
            typeof accepted !== "boolean" ||
            (message !== undefined && typeof message !== "string")
        ) {
            return;
        }

        const id = eventId.toLowerCase();
        if (!this.pendingEventAcks.get(id)?.expectedSockets.has(ws)) return;
        this._recordEventAck(
            id,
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
    
    _handleMessage(ev, ws) {
        if (!ws || ws._intentionalClose || !this.sockets.includes(ws)) return;
        this.inbox.receive(ev.data, ws);
    }

    _processMessage(data, ws) {
        try {
            const message = JSON.parse(data);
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
                if (type === "CLOSED" && this.homeSubscriptions.get(ws)?.id === subId) {
                    this.homeSubscriptions.delete(ws);
                }
                if (this._finishOneShotOnSocket(subId, ws, type === "EOSE", type === "EOSE")) {
                    this._drainOneShotSubscriptionQueue();
                }
                return;
            }

            if (type !== "EVENT") return;
            if (!this._isKnownEventSubscription(subId, ws)) return;
            const seen = subId === this.subId ? this.seenEventIds :
                subId === this.activeProfileNotesSubId ? this.seenProfileEventIds : null;
            // An ID already authenticated for this view cannot displace a displayed event.
            // Other subscriptions still require their own filter and exact-payload authentication.
            if (seen?.has(event?.id) || !this.validator.isEventShapeValid(event)) return;
            if (!this._isExpectedEventForSubscription(subId, event, ws)) return;
            if (!this.validator.isEventAuthentic(event, { shapeChecked: true })) return;
            if (this.validator.isPubkeyBlocked(event.pubkey)) return;
            event._relayUrl = ws._relayUrl ?? "";

            const requestType = this.oneShotSubscriptionFilters.get(subId)?.request.type;
            if (requestType === "profile") {
                this.onMetadataCallback?.(event);
                return;
            }

            if (!this._isTextEventAllowed(event) && !this._isRepostEventAllowed(event)) return;
            if (requestType === "refs" || requestType === "thread") {
                this.onReferencedEventCallback?.(event);
                return;
            }

            if (seen) {
                const isHome = subId === this.subId;
                seen.add(event.id);
                this._trimCacheMap(seen, isHome ? CONFIG.MAX_SEEN_TIMELINE_EVENT_IDS : CONFIG.MAX_SEEN_PROFILE_EVENT_IDS);
                (isHome ? this.onEventCallback : this.onProfileEventCallback)?.(event);
            }
        } catch {
            // Invalid frames or failing callbacks cannot stop the relay inbox.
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

        const { signer, pubkey } = await this._getSigner();
        const event = {
            kind: NOSTR_KINDS.TEXT,
            content,
            created_at: Math.floor(this.now() / 1000),
            tags: [...this.buildPostTags(content), ...extraTags],
            pubkey,
        };

        return this._signAndBroadcast(signer, event);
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
        const { signer, pubkey } = await this._getSigner();
        const event = {
            kind: NOSTR_KINDS.REACTION,
            content: "+",
            created_at: Math.floor(this.now() / 1000),
            tags: [
                ["e", targetId],
                ["p", target.pubkey],
            ],
            pubkey,
        };

        const signed = await this._signAndBroadcast(signer, event);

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
        if (target.kind !== NOSTR_KINDS.TEXT || !this.validator.isEventAuthentic(target)) {
            throw new Error(UI_STRINGS.INVALID_REPOST_TARGET);
        }

        const { signer, pubkey } = await this._getSigner();
        const event = {
            kind: NOSTR_KINDS.REPOST,
            content: JSON.stringify(
                this._toRepostContentEvent(target)
            ),
            created_at: Math.floor(this.now() / 1000),
            tags: [
                ["e", targetId, target._relayUrl ?? ""],
                ["p", target.pubkey ?? ""],
            ],
            pubkey,
        };

        const signed = await this._signAndBroadcast(signer, event);

        this.repostedEventIds.add(targetId);
        return signed;
    }

    async _getSigner() {
        const signer = window.nostr;
        if (typeof signer?.getPublicKey !== "function" || typeof signer.signEvent !== "function") {
            throw new Error(UI_STRINGS.NIP07_REQUIRED);
        }
        const pubkey = await signer.getPublicKey();
        if (!this._isHexPubkey(pubkey) || pubkey !== pubkey.toLowerCase()) {
            throw new Error(UI_STRINGS.INVALID_SIGNED_EVENT);
        }
        if (this.validator.isPubkeyBlocked(pubkey)) throw new Error(UI_STRINGS.BLOCKED_PUBKEY);
        return { signer, pubkey };
    }

    async _signAndBroadcast(signer, event) {
        if (!this.validator.isUnsignedEventValid(event)) throw new Error(UI_STRINGS.INVALID_CONTENT);
        const expected = { ...event, tags: event.tags.map((tag) => [...tag]) };
        const returned = await signer.signEvent(event);
        if (!returned || typeof returned !== "object" || Array.isArray(returned)) {
            throw new Error(UI_STRINGS.INVALID_SIGNED_EVENT);
        }
        const { id, sig, pubkey, kind, created_at, content, tags } = returned;
        const matchingTags = Array.isArray(tags) && tags.length === expected.tags.length &&
            expected.tags.every((tag, index) =>
                Array.isArray(tags[index]) && tag.length === tags[index].length &&
                tag.every((value, position) => value === tags[index][position]));
        if (pubkey !== expected.pubkey || kind !== expected.kind ||
            created_at !== expected.created_at || content !== expected.content || !matchingTags) {
            throw new Error(UI_STRINGS.INVALID_SIGNED_EVENT);
        }

        const signed = { ...expected, id, sig };
        if (!this.validator.isEventAuthentic(signed)) throw new Error(UI_STRINGS.INVALID_SIGNED_EVENT);
        await this._broadcast(signed);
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
            expectedSockets: new Set(openSockets),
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
