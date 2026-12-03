// =======================
// Constants & Config
// =======================
export const CONFIG = {
    MAX_POST_LENGTH: 108,
    MAX_EVENT_CONTENT_BYTES: 8192,
    MAX_METADATA_CONTENT_BYTES: 16384,
    MAX_RELAY_MESSAGE_BYTES: 262144,
    PROFILE_TIMELINE_LIMIT: 20,

    EVENT_BUFFER_FLUSH_TIME_MS: 200,
    MAX_STORED_EVENTS: 500,
    MAX_REFERENCED_EVENTS: 200,
    MAX_PROFILE_CACHE: 1000,

    NOSTR_REQ_LIMIT: 100,
    NOSTR_REQ_SINCE_SECONDS_AGO: 3600,
    PROFILE_REQUEST_CHUNK_SIZE: 50,
    REFERENCED_EVENT_REQUEST_CHUNK_SIZE: 20,
    THREAD_REQUEST_LIMIT: 50,
    MAX_EVENT_REFERENCE_REQUEST_IDS: 20,
    MAX_QUOTE_REFERENCES_PER_EVENT: 3,

    ONE_SHOT_SUBSCRIPTION_TIMEOUT_MS: 15000,
    MAX_ONE_SHOT_SUBSCRIPTIONS: 10,
    PROFILE_REQUEST_CACHE_LIMIT: 5000,
    REFERENCED_EVENT_REQUEST_CACHE_LIMIT: 5000,
    REQUEST_CACHE_TTL_MS: 300000,
    RECONNECT_BASE_DELAY_MS: 5000,
    RECONNECT_MAX_DELAY_MS: 60000,
    EVENT_ACK_TIMEOUT_MS: 10000,

    DEFAULT_RELAYS: [
        "wss://relay-jp.nostr.wirednet.jp",
        "wss://yabu.me",
        "wss://r.kojira.io",
        "wss://nostr.compile-error.net",
    ],
};

export const NOSTR_KINDS = {
    METADATA: 0,
    TEXT: 1,
    REPOST: 6,
    REACTION: 7,
};

export const UI_STRINGS = {
    EMPTY_POST: "本文を入力してください。",
    INVALID_CONTENT: "禁句を含むか、文字数制限を超えています。",
    BLOCKED_PUBKEY: "この公開鍵は遮断されています。",
    NIP07_REQUIRED: "NIP-07対応のNostr拡張機能が必要です。",
    NO_RELAY: "接続中のリレーがありません。",
    EVENT_REJECTED: "リレーに投稿を拒否されました。",
    EVENT_ACK_TIMEOUT: "リレーから投稿確認が返りませんでした。",
    EVENT_ACK_ABORTED: "リレー接続が再構築されたため、送信確認を中断しました。",
    RELAY_DISCONNECTED_DURING_PUBLISH: "送信確認前にリレー接続が切断されました。",
    INVALID_WSS: "有効な wss:// URL を入力してください。",
    INVALID_PUBKEY: "有効な hex 公開鍵 または npub を入力してください。",
    SAVE_RELAY_SUCCESS: "接続設定を保存しました。",
    SAVE_NG_SUCCESS: "禁句を保存しました。",
    SAVE_BLOCKED_SUCCESS: "遮断公開鍵を保存しました。",
    DUPLICATE_RELAY: "そのリレーはすでに登録されています。",
    DUPLICATE_NG: "その禁句はすでに登録されています。",
    DUPLICATE_BLOCKED_PUBKEY: "その公開鍵はすでに遮断されています。",
    COPY_NPUB_SUCCESS: "npub をコピーしました。",
    COPY_NPUB_FAILED: "npub をコピーできませんでした。",
};
