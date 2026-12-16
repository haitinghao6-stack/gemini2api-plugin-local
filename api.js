// api.js —— 与中转站（gemini2api）admin API 的对接封装
import { t } from "./i18n.js";
import { cookieFingerprint } from "./sync.js";

async function getConfig() {
  const defaults = {
    baseUrl: "",
    apiKey: "",
    accountId: "",
    accountLabel: "",
    intervalSeconds: 60,
    cooldownSeconds: 120,
    reenableDisabledGo: false,
  };
  const local = await chrome.storage.local.get(defaults);
  if (local.baseUrl) return local;
  const sync = await chrome.storage.sync.get(defaults);
  if (sync.baseUrl) {
    await chrome.storage.local.set(sync);
    return sync;
  }
  return local;
}

function normalizeBase(baseUrl) {
  return (baseUrl || "").replace(/\/+$/, "");
}

function authHeaders(apiKey) {
  const h = { "Content-Type": "application/json" };
  if (apiKey) h["Authorization"] = `Bearer ${apiKey}`;
  return h;
}

// 插件身份请求头：gemini2api ≥ 1.6.44 看到它就把该账号标成「浏览器保活」、不再由服务端轮换
// （避免两边各自换 PSIDTS 互相顶掉）；旧服务端会忽略这个头。
const KEEPALIVE_HEADER = "X-Gemini2API-Keepalive";

function keepaliveHeaderValue(version = chrome.runtime.getManifest().version) {
  return `gemini2api-plugin/${version}`;
}

/** 提交 cookie 用的请求头（PUT accounts/{id}/cookies 与 POST reload-cookies 共用） */
function submitHeaders(apiKey) {
  return { ...authHeaders(apiKey), [KEEPALIVE_HEADER]: keepaliveHeaderValue() };
}

async function httpError(resp) {
  const body = (await resp.text()).slice(0, 120);
  return t("errHttpStatus", String(resp.status), body);
}

async function fetchStatus(cfg) {
  const base = normalizeBase(cfg.baseUrl);
  if (!base) return { ok: false, error: t("errNoBaseUrl") };
  try {
    const goResp = await fetch(`${base}/admin/api/cookies`, {
      method: "GET",
      headers: authHeaders(cfg.apiKey),
    });
    if (goResp.ok) {
      const data = await goResp.json();
      if (!Array.isArray(data.items)) {
        return { ok: false, error: t("errGoListFormat") };
      }
      const accounts = data.items.map((a) => ({
        id: String(a.id),
        label: a.label == null ? "" : String(a.label),
        note: a.note || "",
        authuser: a.authuser || 0,
        proxy_id: a.proxy_id || 0,
        status: a.status === "enabled" ? (a.health === "dead" ? "expired" : "active") : "disabled",
        is_healthy: a.health !== "dead",
        keepalive_mode: "go",
        psid: null,
      }));
      // Older panels stored both numeric IDs and user-entered labels in accountId.
      if (!cfg.accountLabel && cfg.accountId) {
        const byId = accounts.find((a) => a.id === String(cfg.accountId));
        const matches = byId ? [byId] : accounts.filter((a) => a.label === cfg.accountId);
        if (matches.length === 1 && matches[0].label && accounts.filter((a) => a.label === matches[0].label).length === 1) {
          const current = await chrome.storage.local.get({ accountId: "", accountLabel: "" });
          if (!current.accountLabel && current.accountId === cfg.accountId) {
            cfg.accountLabel = matches[0].label;
            cfg.accountId = "";
            await chrome.storage.local.set({ accountLabel: cfg.accountLabel, accountId: "" });
          }
        }
      }
      return { ok: true, backend: "go", accounts, raw: data };
    }
    if (goResp.status !== 404) return { ok: false, error: await httpError(goResp) };

    const resp = await fetch(`${base}/admin/status`, {
      method: "GET",
      headers: authHeaders(cfg.apiKey),
    });
    if (!resp.ok) return { ok: false, error: await httpError(resp) };
    const data = await resp.json();
    return { ok: true, backend: "legacy", accounts: data.accounts || [], raw: data };
  } catch (e) {
    return { ok: false, error: t("errRequestFail", e.message) };
  }
}

const replacementKey = (cfg, label) => `goReplacement:${normalizeBase(cfg.baseUrl)}:${label}`;
const loginRejected = (detail) => /没有登录态|被重定向到登录页|no SNlM0e|redirected to login/i.test(String(detail || ""));
async function getGoReplacement(cfg, label = cfg.accountLabel) {
  const key = replacementKey(cfg, label);
  return (await chrome.storage.local.get(key))[key] || null;
}
async function clearGoReplacement(cfg, label) {
  await chrome.storage.local.remove(replacementKey(cfg, label));
}

/** Panel-equivalent import: one POST, no deletion, check, PUT or binding change.
 * An intent journal blocks duplicate POSTs after a lost/ambiguous response.
 * It intentionally contains no raw credentials.
 */
const goImportKey = (cfg) => `goImport:${normalizeBase(cfg.baseUrl)}`;
async function clearGoImport(cfg) {
  await chrome.storage.local.remove(goImportKey(cfg));
}
async function importGoAccount(cfg, { label = "", note = "", authuser = 0, cookie = "" }) {
  const base = normalizeBase(cfg.baseUrl);
  if (!base) return { ok: false, error: t("errNoBaseUrl") };
  if (!Number.isInteger(authuser) || authuser < 0 || authuser > 9 || typeof cookie !== "string" || !cookie.trim()) {
    return { ok: false, error: t("importInvalid") };
  }
  if (typeof label !== "string" || !label.trim()) return { ok: false, error: t("importLabelRequired") };
  label = label.trim();
  const key = goImportKey(cfg);
  if ((await chrome.storage.local.get(key))[key]) return { ok: false, uncertain: true, error: t("importUncertain") };
  // A read-only probe prevents accidentally submitting to a legacy backend.
  let probe;
  try {
    probe = await fetch(`${base}/admin/api/cookies`, { headers: authHeaders(cfg.apiKey), signal: AbortSignal.timeout(30000) });
    if (!probe.ok) return { ok: false, error: t("importGoOnly") };
    const list = await probe.json();
    if (!Array.isArray(list.items)) return { ok: false, error: t("importGoOnly") };
    // Disabled rows also occupy their labels. Never replace through new import.
    if (list.items.some((account) => String(account.label ?? "").trim() === label)) {
      return { ok: false, error: t("importLabelDuplicate") };
    }
  } catch { return { ok: false, error: t("importProbeFail") }; }
  const body = { label: String(label).trim(), note: String(note).trim(), authuser, cookie: cookie.trim() };
  await chrome.storage.local.set({ [key]: { label: body.label, authuser, at: Date.now() } });
  try {
    const resp = await fetch(`${base}/admin/api/cookies`, {
      method: "POST", headers: authHeaders(cfg.apiKey), body: JSON.stringify(body), signal: AbortSignal.timeout(30000),
    });
    if (!resp.ok) {
      // These responses cannot be a partial accountAdd + accountSetAuthUser success.
      if ([400, 401, 403, 404, 405, 413].includes(resp.status)) {
        await clearGoImport(cfg);
        return { ok: false, error: t("importRejected", String(resp.status)) };
      }
      return { ok: false, uncertain: true, error: t("importUncertain") };
    }
    const data = await resp.json();
    if (!/^[1-9]\d*$/.test(String(data.id))) return { ok: false, uncertain: true, error: t("importUncertain") };
    // Keep the confirmed ID in case worker shutdown happens before journal removal.
    await chrome.storage.local.set({ [key]: { id: String(data.id), label: body.label, authuser, at: Date.now() } });
    await clearGoImport(cfg);
    return { ok: true, accountId: String(data.id) };
  } catch { return { ok: false, uncertain: true, error: t("importUncertain") }; }
}

async function submitGoCookies(cfg, accountId, fullCookie, accountLabel = "") {
  const base = normalizeBase(cfg.baseUrl);
  const label = String(accountLabel || cfg.accountLabel || "").trim();
  if (!accountId || !label) return { ok: false, error: t("errGoTargetMissing", label || accountId) };
  if (!fullCookie.split("; ").some((part) => part.startsWith("SAPISID=") && part.length > 8)) {
    return { ok: false, error: t("errGoMissingSapisid") };
  }
  try {
    const list = async () => {
      const st = await fetchStatus(cfg);
      if (!st.ok || st.backend !== "go") throw new Error(st.error || t("errGoListFormat"));
      return st.accounts;
    };
    const request = async (path, method, body) => {
      const resp = await fetch(`${base}/admin/api/cookies${path}`, {
        method, headers: submitHeaders(cfg.apiKey), ...(body ? { body: JSON.stringify(body) } : {}),
      });
      if (!resp.ok) throw new Error(t("errPutFail", String(resp.status), (await resp.text()).slice(0, 120)));
      return resp;
    };
    let pending = await getGoReplacement(cfg, label);
    const resumed = Boolean(pending);
    let accounts = await list();
    if (!pending) {
      const matches = accounts.filter((a) => a.label === label);
      if (matches.length !== 1 || matches[0].id !== String(accountId)) {
        throw new Error(t(matches.length > 1 ? "duplicateAccountLabel" : "errGoTargetMissing", label));
      }
      const old = matches[0];
      if (old.status === "disabled" && !cfg.reenableDisabledGo) throw new Error(t("logSyncDisabled", label));
      // New accounts lose the old proxy binding. On Go versions with PUT, update
      // the existing row so its ID, proxy and authuser stay attached.
      const update = await fetch(`${base}/admin/api/cookies/${encodeURIComponent(old.id)}`, {
        method: "PUT", headers: submitHeaders(cfg.apiKey),
        body: JSON.stringify({ label, cookie: fullCookie }),
      });
      if (update.ok) {
        const check = await (await request(`/${old.id}/check`, "POST")).json();
        if (check.ok !== true) {
          const detail = [check.detail, check.proxy_name && `出口 ${check.proxy_name}`].filter(Boolean).join("；");
          throw Object.assign(new Error(`${t("errGoInPlaceInvalid")}${detail ? `（${detail}）` : ""}`),
            { loginExpired: loginRejected(check.detail) });
        }
        if (old.status === "disabled") {
          await request(`/${old.id}`, "PATCH", { status: "enabled" });
        }
        const updated = (await list()).find((a) => a.id === old.id);
        if (!updated || updated.label !== label || updated.status !== "active" ||
            updated.note !== old.note || updated.authuser !== old.authuser || updated.proxy_id !== old.proxy_id) {
          throw new Error(t("errGoReplacementVerify", old.id));
        }
        return { ok: true, via: `Go PUT cookies/${old.id} (label ${label})`,
          accountId: old.id, accountLabel: label, cookieHash: await cookieFingerprint(fullCookie, "") };
      }
      if (update.status !== 405 && update.status !== 501) {
        throw new Error(t("errPutFail", String(update.status), (await update.text()).slice(0, 120)));
      }
      pending = { oldId: old.id, newId: null, label, note: old.note, authuser: old.authuser,
        hash: await cookieFingerprint(fullCookie, "") };
      // Persist before POST: a lost response must not cause repeated account creation.
      await chrome.storage.local.set({ [replacementKey(cfg, label)]: pending });
      const created = await (await request("", "POST", {
        label, cookie: fullCookie, note: old.note, authuser: old.authuser,
      })).json();
      if (!/^\d+$/.test(String(created.id)) || String(created.id) === old.id) {
        throw new Error(t("errGoReplacementUnknown"));
      }
      pending.newId = String(created.id);
      await chrome.storage.local.set({ [replacementKey(cfg, label)]: pending });
    }
    if (!pending.newId) throw new Error(t("errGoReplacementUnknown"));
    accounts = await list();
    const fresh = accounts.find((a) => a.id === pending.newId);
    const old = accounts.find((a) => a.id === pending.oldId);
    if (!fresh || fresh.status !== "active" || fresh.label !== label || fresh.note !== pending.note || fresh.authuser !== pending.authuser ||
        (old && old.label !== label) || accounts.some((a) => a.label === label && ![pending.oldId, pending.newId].includes(a.id))) {
      throw new Error(t("errGoReplacementVerify", pending.newId));
    }
    const check = await (await request(`/${pending.newId}/check`, "POST")).json();
    // Go's actual response is {ok, detail}, not {valid}.
    if (check.ok !== true) {
      const rollbackAccounts = await list();
      if (rollbackAccounts.some((a) => a.id === pending.oldId && a.label === label) &&
          rollbackAccounts.some((a) => a.id === pending.newId && a.label === label)) {
        await request(`/${pending.newId}`, "DELETE");
        if ((await list()).some((a) => a.id === pending.newId)) throw new Error(t("errGoReplacementVerify", pending.newId));
        await clearGoReplacement(cfg, label);
      }
      const detail = [check.detail, check.proxy_name && `出口 ${check.proxy_name}`].filter(Boolean).join("；");
      throw Object.assign(new Error(`${t("errGoCandidateInvalid")}${detail ? `（${detail}）` : ""}`),
        { loginExpired: loginRejected(check.detail) });
    }
    // Re-read immediately before deletion, so a changed binding stops the operation.
    accounts = await list();
    if (!accounts.some((a) => a.id === pending.newId && a.label === label && a.status === "active") ||
        accounts.some((a) => a.id === pending.oldId && a.label !== label) ||
        accounts.some((a) => a.label === label && ![pending.oldId, pending.newId].includes(a.id))) {
      throw new Error(t("errGoReplacementVerify", pending.newId));
    }
    if (accounts.some((a) => a.id === pending.oldId)) await request(`/${pending.oldId}`, "DELETE");
    accounts = await list();
    const matches = accounts.filter((a) => a.label === label);
    if (matches.length !== 1 || matches[0].id !== pending.newId || matches[0].status !== "active" ||
        accounts.some((a) => a.id === pending.oldId)) {
      throw new Error(t("errGoReplacementVerify", pending.newId));
    }
    await clearGoReplacement(cfg, label);
    await chrome.storage.local.set({ goLastReplacement: { label, id: pending.newId, at: Date.now() } });
    return { ok: true, via: `Go replace ${pending.oldId} → ${pending.newId} (label ${label})`,
      accountId: pending.newId, accountLabel: label, cookieHash: pending.hash, resumed };
  } catch (e) {
    return { ok: false, error: t("errPutRequestFail", e.message), loginExpired: e.loginExpired === true };
  }
}

async function submitCookies(cfg, accountId, psid, psidts, fullCookie = "", backend = "legacy", accountLabel = "") {
  const base = normalizeBase(cfg.baseUrl);
  if (!base) return { ok: false, error: t("errNoBaseUrl") };
  if (backend === "go") {
    if (!fullCookie) return { ok: false, error: t("errPutFail", "400", "完整 Cookie 为空") };
    return submitGoCookies(cfg, accountId, fullCookie, accountLabel);
  }
  const body = JSON.stringify({ psid, psidts: psidts || "" });

  if (accountId) {
    try {
      const resp = await fetch(`${base}/admin/accounts/${encodeURIComponent(accountId)}/cookies`, {
        method: "PUT",
        headers: submitHeaders(cfg.apiKey),
        body,
      });
      if (resp.ok) return { ok: true, via: `PUT accounts/${accountId}` };
      const errText = (await resp.text()).slice(0, 120);
      if (resp.status === 404) {
        // 兼容后台 Service Worker 尚未重载、或旧版调用方误走 legacy 路径的情况：
        // Go 版没有 /admin/accounts/{id}/cookies，发现 404 后探测 Go Cookie API，
        // 用完整 Cookie 执行 Go 版校验后替换。
        try {
          const probe = await fetch(`${base}/admin/api/cookies`, {
            method: "GET", headers: authHeaders(cfg.apiKey),
          });
          if (probe.ok && fullCookie) return submitGoCookies(cfg, accountId, fullCookie, accountLabel);
        } catch { /* 保留原始 404 错误 */ }
        return { ok: false, error: t("errAccountNotFound", accountId) };
      }
      return { ok: false, error: t("errPutFail", String(resp.status), errText) };
    } catch (e) {
      return { ok: false, error: t("errPutRequestFail", e.message) };
    }
  }

  try {
    const resp = await fetch(`${base}/admin/reload-cookies`, {
      method: "POST",
      headers: submitHeaders(cfg.apiKey),
      body,
    });
    if (resp.ok) return { ok: true, via: "POST reload-cookies" };
    return { ok: false, error: t("errReloadFail", String(resp.status), (await resp.text()).slice(0, 120)) };
  } catch (e) {
    return { ok: false, error: t("errReloadRequestFail", e.message) };
  }
}

async function checkAccount(cfg, accountId, backend = "legacy") {
  const base = normalizeBase(cfg.baseUrl);
  if (!base || !accountId) return { ok: false, error: t("errMissingConfig") };
  try {
    const url = backend === "go"
      ? `${base}/admin/api/cookies/${encodeURIComponent(accountId)}/check`
      : `${base}/admin/accounts/${encodeURIComponent(accountId)}/check`;
    const resp = await fetch(url, {
      method: backend === "go" ? "POST" : "GET",
      headers: authHeaders(cfg.apiKey),
    });
    if (!resp.ok) return { ok: false, error: await httpError(resp) };
    const data = await resp.json();
    const valid = backend === "go" ? data.ok : data.valid;
    const status = data.status || (valid === true ? "active" : valid === false ? "expired" : "");
    return { ok: true, status, valid, raw: data };
  } catch (e) {
    return { ok: false, error: t("errRequestFail", e.message) };
  }
}

export { getConfig, fetchStatus, submitCookies, checkAccount, normalizeBase, KEEPALIVE_HEADER, keepaliveHeaderValue, getGoReplacement, clearGoReplacement, importGoAccount, clearGoImport };
