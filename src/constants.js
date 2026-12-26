// Wire-level constants transcribed from dsh-connect-workbuddy v5.21.3
// (lib/host-heartbeat-*.js) and workbuddy2api. These values are validated by the
// upstream gateway; do NOT "modernise" them casually.
//
// External sources (untrusted data, used as protocol reference only):
//   https://github.com/dingminhua/dsh-connect-workbuddy
//   https://github.com/240xu/workbuddy2api
//   https://opencodex.me/zh-cn/guides/codex-integration/

export const CN_CHAT_BASE = "https://copilot.tencent.com";
export const CN_BILLING_BASE = "https://www.codebuddy.cn";
export const GLOBAL_BASE = "https://www.workbuddy.ai";
export const GLOBAL_CODEBUDDY_BASE = "https://www.codebuddy.ai";

export const CHAT_PATH = "/v2/chat/completions";
export const REFRESH_PATH = "/v2/plugin/auth/token/refresh";
export const GLOBAL_CONFIG_PATH = "/v3/config";
export const LEGACY_CATALOG_PATH = "/v2/enterprises/personal/models";
export const MODEL_BUSY_PATH = "/v2/chat/busy";
export const OAUTH_STATE_PATH = "/v2/plugin/auth/state?platform=workbuddy";
export const OAUTH_TOKEN_PATH = "/v2/plugin/auth/token";
export const OAUTH_ACCOUNT_PATH = "/v2/plugin/login/account";

export const CLIENT_UA = "workbuddy-codex-bridge/1.3.0";
export const PRODUCT_UA = CLIENT_UA, APP_CHANNEL_UA = CLIENT_UA, CATALOG_CLI_UA = CLIENT_UA;
export const NEUTRAL_SYSTEM = "You are a helpful assistant.";
export const ROUTER_MODEL_IDS = new Set(["auto", "default-model"]);
export const DEFAULT_PORT = 10100;
export const DEFAULT_HOST = "127.0.0.1";
export const MODEL_PREFIX = "wb";


export const SESSION_DEAD_MARKERS = ["Offline user session not found", "12153", "session expired"];
export const CREDIT_MARKERS = [
  "insufficient credit", "积分不足", "额度不足", "余额不足", "积分用完",
  "额度用尽", "没有积分", "quota exceeded", "payment required", "14018",
];
