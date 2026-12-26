import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { ROOT } from "./local.js";
import {
  CN_CHAT_BASE, GLOBAL_BASE, GLOBAL_CODEBUDDY_BASE, REFRESH_PATH,
  CHAT_PATH, CLIENT_UA, CN_BILLING_BASE,
  OAUTH_STATE_PATH, OAUTH_TOKEN_PATH, OAUTH_ACCOUNT_PATH,
  SESSION_DEAD_MARKERS, CREDIT_MARKERS,
} from "./constants.js";


const isGlobalDomain = (d) => /\.(workbuddy|codebuddy)\.ai$/iu.test(d || "");
export const regionOf = (d) => (isGlobalDomain(d) ? "global" : "cn");

export function chatBase(domain, cnBaseOverride) {
  if (isGlobalDomain(domain)) throw new Error("Domestic accounts only");
  return CN_CHAT_BASE;
}
export function billingBase(domain) {
  return isGlobalDomain(domain)
    ? (/codebuddy\.ai/iu.test(domain) ? GLOBAL_CODEBUDDY_BASE : GLOBAL_BASE)
    : CN_BILLING_BASE;
}
export function originReferer(domain) {
  return billingBase(domain);
}

const ownAuthPath = () => path.join(ROOT, 'state','cn-session.dpapi');
function protect(input, encrypt) {
  const op = encrypt ? 'Protect' : 'Unprotect';
  const script = 'Add-Type -AssemblyName System.Security; $ErrorActionPreference="Stop"; $val=[Convert]::FromBase64String([Console]::In.ReadToEnd()); $enc=[System.Security.Cryptography.ProtectedData]::'+op+'($val,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Out.Write([Convert]::ToBase64String($enc))';
  const proc = spawnSync(path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe'),['-NoProfile','-NonInteractive','-Command',script],{input:Buffer.from(input).toString('base64'),encoding:'utf8',windowsHide:true,timeout:15000});
  if (proc.status !== 0 || !proc.stdout) throw Error('Windows session protection failed');
  return Buffer.from(proc.stdout.trim(),'base64');
}
function saveSession(p, data) {
  const temp = p + '.'+process.pid+'.new';
  fs.writeFileSync(temp,protect(data,true),{mode:0o600,flag:'wx'});
  fs.renameSync(temp,p);
}
function expiryToMs(v) {
  if (!v || v <= 0) return 0;
  return v > 0xe8d4a51000 ? v : v * 1000;
}

// A credential is the normalised shape every other module consumes.
function normalize(raw, source, filePath) {
  if (!raw) return null;
  const auth = raw.auth || raw;
  const account = raw.account || raw;
  const accessToken = auth.accessToken || auth.access_token;
  if (!accessToken || typeof accessToken !== "string") return null;
  return {
    accessToken,
    refreshToken: auth.refreshToken || auth.refresh_token || "",
    expiresAtMs: expiryToMs(auth.expiresAt ?? auth.expires_at),
    domain: auth.domain || "",
    uid: String(account.uid || account.userId || account.uniqueUserId || ""),
    enterpriseId: String(account.enterpriseId || account.enterprise_id || ""),
    nickname: String(account.nickname || ""),
    uin: String(account.uin || ""),
    source,
    filePath,
  };
}

export async function discoverCredential() {
  const p=ownAuthPath();
  if(fs.existsSync(p)) {
    const c=normalize(JSON.parse(protect(fs.readFileSync(p),false).toString('utf8')),'oauth',p);
    if(c && regionOf(c.domain)==='cn') return c;
  }
  throw Object.assign(Error('Please sign in with the CN account.'),{code:'NO_CREDENTIAL'});
}
// ---- refresh ---------------------------------------------------------------
function commonHeaders(cred) {
  const origin = originReferer(cred.domain);
  return {
    Accept: "application/json, text/plain, */*",
    "X-Requested-With": "XMLHttpRequest",
    Origin: origin,
    Referer: `${origin}/`,
    "User-Agent": CLIENT_UA,
  };
}
function refreshHeaders(cred) {
  return {
    ...commonHeaders(cred),
    "Content-Type": "application/json",
    "X-Refresh-Token": cred.refreshToken,
    "X-Auth-Refresh-Source": "workbuddy",
    ...(cred.enterpriseId ? { "X-Enterprise-Id": cred.enterpriseId } : {}),
  };
}

export function needsRefresh(cred, withinMs = 120000) {
  return !cred.expiresAtMs || cred.expiresAtMs - Date.now() < withinMs;
}

export async function refreshCredential(cred, config = {}) {
  if (!cred.refreshToken) throw new Error("credential has no refreshToken; re-login required");
  const base = chatBase(cred.domain, config.cnBase);
  const res = await fetch(`${base}${REFRESH_PATH}`, { redirect: "error",
    method: "POST", headers: refreshHeaders(cred), body: "{}",
    signal: AbortSignal.timeout(30000),
  });
  const text = await res.text();
  let env;
  try { env = JSON.parse(text); } catch { throw new Error(`refresh returned non-JSON (http ${res.status})`); }
  const data = env.data || {};
  if (!res.ok || (env.code && env.code !== 0 && env.code !== 200) || !data.accessToken) {
    throw new Error(`token refresh failed (http ${res.status}, code ${env.code}): ${env.msg || text.slice(0, 200)}`);
  }
  cred.accessToken = data.accessToken;
  if (data.refreshToken) cred.refreshToken = data.refreshToken;
  if (data.expiresIn > 0) cred.expiresAtMs = Date.now() + data.expiresIn * 1000;
  if (data.domain && regionOf(data.domain)!=="cn") throw new Error("Unexpected account region");
  if (data.domain) cred.domain = data.domain;
  // Store the refreshed session under the current Windows account.
  try {
    const p = ownAuthPath(regionOf(cred.domain));
    fs.mkdirSync(path.dirname(p), { recursive: true });
    saveSession(p, JSON.stringify({
      version: 1,
      auth: {
        accessToken: cred.accessToken, refreshToken: cred.refreshToken,
        expiresAt: Math.floor(cred.expiresAtMs / 1000), domain: cred.domain,
        lastRefreshTime: Date.now(),
      },
      account: { uid: cred.uid, enterpriseId: cred.enterpriseId, nickname: cred.nickname, uin: cred.uin },
    }, null, 2), { mode: 0o600 });
    cred.filePath = p;
  } catch { /* non-fatal */ }
  return cred;
}

export async function ensureFreshCredential(cred, config = {}) {
  if (needsRefresh(cred)) return await refreshCredential(cred, config);
  return cred;
}

// ---- device OAuth login ----------------------------------------------------
function firstString(obj, keys) {
  for (const k of keys) if (typeof obj?.[k] === "string" && obj[k]) return obj[k];
  return "";
}
function expiryMs(obj) {
  const v = obj.expiresAt ?? obj.expires_at ?? obj.ExpiresAt;
  if (v) return expiryToMs(Number(v) || 0);
  const i = obj.expiresIn ?? obj.expires_in ?? obj.ExpiresIn;
  return i ? Date.now() + Number(i) * 1000 : 0;
}

export async function oauthLogin({ region = "cn", onUri = () => {} } = {}) {
  if(region!=="cn") throw Error("Domestic accounts only");
  const base = CN_BILLING_BASE;
  const startRes = await fetch(`${base}${OAUTH_STATE_PATH}`, { redirect: "error",
    method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: "{}", signal: AbortSignal.timeout(30000),
  });
  const startEnv = await startRes.json().catch(() => ({}));
  const d = startEnv.data || startEnv;
  const state = firstString(d, ["state", "State"]);
  if (!state) throw new Error("OAuth start failed");
  const authUrl = firstString(d, ["authUrl", "auth_url", "url", "Url"]) ||
    `${base}/login?state=${encodeURIComponent(state)}`;
  const dest = new URL(authUrl);
  if (dest.origin !== 'https://www.codebuddy.cn' || dest.username || dest.password) throw Error("unexpected login host");
  onUri(dest.href);

  const deadline = Date.now() + 600000;
  let tokenData = null;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 2000));
    try {
      const r = await fetch(`${base}${OAUTH_TOKEN_PATH}?state=${encodeURIComponent(state)}`, { redirect: "error",
        headers: { Accept: "application/json" }, signal: AbortSignal.timeout(30000),
      });
      const env = await r.json().catch(() => ({}));
      const td = env.data || env;
      if ((env.code === 0 || env.code === 200 || env.code === undefined) && firstString(td, ["accessToken", "access_token", "AccessToken"])) {
        tokenData = td; break;
      }
    } catch { /* keep polling */ }
  }
  if (!tokenData) throw new Error("oauth login timed out (10 min)");
  if (regionOf(tokenData.domain)!=="cn") throw new Error("Unexpected account region");
  const accessToken = firstString(tokenData, ["accessToken", "access_token", "AccessToken"]);
  let profile = {};
  try {
    const r = await fetch(`${base}${OAUTH_ACCOUNT_PATH}`, { redirect: "error",
      headers: {
        Authorization: `Bearer ${accessToken}`, Accept: "application/json",
        ...(tokenData.domain ? { "X-Domain": tokenData.domain } : {}),
      }, signal: AbortSignal.timeout(30000),
    });
    profile = (await r.json().catch(() => ({})))?.data || {};
  } catch { /* profile optional */ }

  const cred = {
    accessToken,
    refreshToken: firstString(tokenData, ["refreshToken", "refresh_token", "RefreshToken"]),
    expiresAtMs: expiryMs(tokenData),
    domain: firstString(tokenData, ["domain", "Domain"]) || (region === "global" ? "www.workbuddy.ai" : "www.workbuddy.cn"),
    uid: String(firstString(profile, ["uid", "userId", "Uid"]) || firstString(tokenData, ["uid", "userId"])),
    enterpriseId: String(firstString(profile, ["enterpriseId", "enterprise_id"]) || firstString(tokenData, ["enterpriseId", "enterprise_id"])),
    nickname: firstString(profile, ["nickname", "NickName", "ScreenName"]),
    uin: String(firstString(profile, ["uin", "Uin"])),
    source: "oauth",
  };
  if(regionOf(cred.domain)!=="cn") throw Error("Unexpected account region");
  const p = ownAuthPath(region);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  saveSession(p, JSON.stringify({
    version: 1,
    auth: {
      accessToken: cred.accessToken, refreshToken: cred.refreshToken,
      expiresAt: Math.floor((cred.expiresAtMs || Date.now() + 3600000) / 1000),
      domain: cred.domain, lastRefreshTime: Date.now(),
    },
    account: { uid: cred.uid, enterpriseId: cred.enterpriseId, nickname: cred.nickname, uin: cred.uin },
  }, null, 2), { mode: 0o600 });
  cred.filePath = p;
  return cred;
}

export function classifyUpstream(status, body) {
  const s = String(body || "");
  if (status === 402 || CREDIT_MARKERS.some((m) => s.toLowerCase().includes(m.toLowerCase()))) return "hard_credit";
  if (SESSION_DEAD_MARKERS.some((m) => s.includes(m))) return "session_dead";
  if (status === 429) return "soft_rate";
  if (status === 404) return "not_found";
  if (status >= 500) return "server";
  if (/\b11128\b/.test(s)) return "channel_reject";
  if (/\b11133\b/.test(s)) return "invalid_params";
  if (/\b11140\b/.test(s)) return "account_restricted";
  if (/\b11101\b/.test(s)) return "non_stream_rejected";
  if (/\b11102\b/.test(s)) return "unknown_model";
  return "client";
}
