// popup.js —— 状态面板：展示账号状态、本地 Cookie、动作日志，手动触发检查/刷新
import { getConfig, fetchStatus, clearGoReplacement } from "./api.js";
import { readGeminiCookies, readImportCookies, isSameAccount, maskCookie, COOKIE_PSID, COOKIE_PSIDTS } from "./cookies.js";
import { t, localizePage, accountStatusText, escapeHtml } from "./i18n.js";
import { displayStatus } from "./sync.js";

const $ = (id) => document.getElementById(id);
let showFullCookie = false;
let accountsRender = 0;
let cookieRender = 0;

function statusLabel(status, coolingDown) {
  const text = accountStatusText(status, coolingDown);
  let cls = "expired";
  if (coolingDown || status === "expired" || status === "disabled") cls = "expired";
  else if (status === "active" || status === "refreshing") cls = "active";
  else if (status === "unhealthy") cls = "unhealthy";
  return { cls, text };
}

async function renderLoginAlert() {
  const { psid } = await readGeminiCookies();
  const { geminiLoginAlert } = await chrome.storage.local.get("geminiLoginAlert");
  const kind = !psid ? "missing" : geminiLoginAlert?.kind;
  $("loginAlert").hidden = !kind;
  if (kind) $("loginAlertTitle").textContent = t(kind === "missing" ? "loginAlertMissingTitle" : "loginAlertRejectedTitle");
}

async function renderAccounts(silent = false) {
  const generation = ++accountsRender;
  const box = $("accounts");
  const cfg = await getConfig();
  if (!cfg.baseUrl) {
    box.innerHTML = `<div class="empty">${escapeHtml(t("noRelayConfigured"))}</div>`;
    return;
  }
  if (!silent) box.innerHTML = `<div class="empty">${escapeHtml(t("querying"))}</div>`;
  const st = await fetchStatus(cfg);
  if (generation !== accountsRender) return;
  if (!st.ok) {
    box.innerHTML = `<div class="empty" style="color:#d93025">${escapeHtml(t("queryFailed", st.error))}</div>`;
    return;
  }
  let list = st.accounts;
  if (st.backend === "go" && (cfg.accountLabel || cfg.accountId)) {
    list = list.filter((a) => cfg.accountLabel ? a.label === cfg.accountLabel : String(a.id) === String(cfg.accountId));
  } else if (cfg.accountId) list = list.filter((a) => a.id === cfg.accountId);
  if (!list.length) {
    const message = st.backend === "go" && cfg.accountLabel
      ? t("goBindingMissing", cfg.accountLabel, st.accounts.map((a) => a.label || `#${a.id}`).join(", ") || t("noAccounts"))
      : t("noAccounts");
    box.innerHTML = `<div class="empty">${escapeHtml(message)}</div>`;
    return;
  }
  box.innerHTML = list.map((a) => {
    // displayStatus：仍报 active 但 is_healthy === false 时，旧中转站显示「会话失效」（红色），
    // ≥ 1.6.44 显示「不健康」（橙色，中转站自身的问题，插件不救）
    const { cls, text: label } = statusLabel(displayStatus(a), a.cooling_down);
    const id = escapeHtml(a.id);
    const labelText = a.label ? `<div class="cookie">${escapeHtml(t("accountLabelDisplay"))}: ${escapeHtml(a.label)}</div>` : "";
    const ck = a.psid ? `<div class="cookie">PSID ${escapeHtml(maskCookie(a.psid, t("cookieEmpty")))}</div>` : "";
    return `<div class="acct"><div><b>${id}</b>${labelText}${ck}</div><span class="badge ${cls}">${escapeHtml(label)}</span></div>`;
  }).join("");
}

async function renderLog() {
  const { actionLog = [] } = await chrome.storage.local.get("actionLog");
  const el = $("log");
  if (!actionLog.length) { el.innerHTML = `<div class="empty">${escapeHtml(t("noLogEntries"))}</div>`; return; }
  el.innerHTML = actionLog.map((e) =>
    `<div class="line ${escapeHtml(e.level)}">${escapeHtml(e.ts)} · ${escapeHtml(e.msg)}</div>`
  ).join("");
}

async function renderCookie() {
  const generation = ++cookieRender;
  const box = $("cookieBody");
  const { psid, psidts } = await readGeminiCookies();
  const empty = t("cookieEmpty");

  const fmt = (v) => v ? escapeHtml(showFullCookie ? v : maskCookie(v, empty)) : null;
  const row = (name, v) => {
    if (!v) return `<div class="ck-row"><span class="ck-name">${escapeHtml(name)}</span><span class="ck-val ck-miss">${escapeHtml(t("cookieNotRead"))}</span></div>`;
    return `<div class="ck-row"><span class="ck-name">${escapeHtml(name)} <span class="ck-ok">${escapeHtml(t("cookieChars", String(v.length)))}</span></span><span class="ck-val">${fmt(v)}</span></div>`;
  };

  let html = row("__Secure-1PSID", psid) + row("__Secure-1PSIDTS", psidts);
  const { geminiLoginAlert } = await chrome.storage.local.get("geminiLoginAlert");

  if (!psid) {
    html += `<div class="ck-match ck-miss">${escapeHtml(t("notLoggedInGemini"))}</div>`;
  } else {
    const cfg = await getConfig();
    if (cfg.baseUrl) {
      const st = await fetchStatus(cfg);
      if (st.ok) {
        if (st.backend === "go" && (cfg.accountLabel || cfg.accountId)) {
          const acct = cfg.accountLabel
            ? st.accounts.find((a) => a.label === cfg.accountLabel)
            : st.accounts.find((a) => String(a.id) === String(cfg.accountId));
          if (acct?.label && acct.label !== cfg.accountLabel) await chrome.storage.local.set({ accountLabel: acct.label });
          if (!acct) {
            const available = st.accounts.map((a) => a.label || `#${a.id}`).join(", ") || t("noAccounts");
            html += `<div class="ck-match ck-miss">${escapeHtml(t("goBindingMissing", cfg.accountLabel || cfg.accountId, available))}</div>`;
          } else if (geminiLoginAlert) {
            html += `<div class="ck-match ck-miss">${escapeHtml(t("loginAlertRejectedTitle"))}</div>`;
          } else {
            html += `<div class="ck-match ck-ok">${escapeHtml(t("cookieMatchOk", acct.label))}</div>`;
          }
        } else if (cfg.accountId) {
          const acct = st.accounts.find((a) => a.id === cfg.accountId);
          if (!acct) {
            html += `<div class="ck-match ck-miss">${escapeHtml(t("relayNoAccount", cfg.accountId))}</div>`;
          } else if (st.backend === "go" && geminiLoginAlert) {
            html += `<div class="ck-match ck-miss">${escapeHtml(t("loginAlertRejectedTitle"))}</div>`;
          } else if (st.backend === "go" || isSameAccount(psid, acct.psid)) {
            html += `<div class="ck-match ck-ok">${escapeHtml(t("cookieMatchOk", cfg.accountId))}</div>`;
          } else {
            html += `<div class="ck-match" style="color:#b06000">${escapeHtml(t("cookieMismatchWarn", cfg.accountId))}</div>`;
          }
        } else {
          const matched = st.backend === "go" ? st.accounts[0] : st.accounts.find((a) => isSameAccount(psid, a.psid));
          if (matched && st.backend === "go" && geminiLoginAlert) {
            html += `<div class="ck-match ck-miss">${escapeHtml(t("loginAlertRejectedTitle"))}</div>`;
          } else if (matched) {
            html += `<div class="ck-match ck-ok">${escapeHtml(t("autoMatchOk", matched.id))}</div>`;
          } else {
            html += `<div class="ck-match ck-miss">${escapeHtml(t("noAccountIdMismatch"))}</div>`;
          }
        }
      }
    }
  }
  if (generation === cookieRender) box.innerHTML = html;
}

async function loadAccountId() {
  const cfg = await getConfig();
  $("accountLabel").value = cfg.accountLabel || cfg.accountId || "";
}

function bindMsg(text, ok) {
  const el = $("bindMsg");
  el.textContent = text;
  el.className = "bind-msg " + (ok ? "ok" : "err");
}

async function saveAccountId() {
  const accountLabel = $("accountLabel").value.trim();
  const cfg = await getConfig();
  const st = await fetchStatus(cfg);
  if (!st.ok) { bindMsg(st.error, false); return; }
  if (st.backend === "go") {
    if (accountLabel && !st.accounts.some((a) => a.label === accountLabel)) {
      bindMsg(t("goBindingMissing", accountLabel,
        st.accounts.map((a) => a.label || `#${a.id}`).join(", ") || t("noAccounts")), false);
      return;
    }
    if (accountLabel && st.accounts.filter((a) => a.label === accountLabel).length > 1) {
      bindMsg(t("duplicateAccountLabel", accountLabel), false);
      return;
    }
    await chrome.storage.local.set({ accountLabel, accountId: "" });
    // Rebinding a unique, verified label is the explicit recovery action after an uncertain POST.
    if (accountLabel) await clearGoReplacement(cfg, accountLabel);
  } else {
    await chrome.storage.local.set({ accountId: accountLabel, accountLabel: "" });
  }
  bindMsg(accountLabel ? t("boundAccount", accountLabel) : t("clearedBinding"), true);
  await refreshAll();
}

async function refreshAll() {
  await loadAccountId();
  await Promise.all([renderAccounts(), renderLog(), renderCookie(), renderLoginAlert()]);
}

function updateToggleCookieLabel() {
  $("toggleCookie").textContent = t(showFullCookie ? "toggleCookieHide" : "toggleCookieShow");
}

function importAuthuser() {
  const value = $("importAuthuser").value.trim();
  if (!/^[0-9]$/.test(value)) throw new Error(t("importInvalid"));
  return Number(value);
}
let importing = false;
$("collectImport").addEventListener("click", async () => {
  if (importing) return;
  importing = true;
  $("collectImport").disabled = $("submitImport").disabled = true;
  try {
    $("importCookie").value = "";
    $("importCookie").value = await readImportCookies(importAuthuser());
    $("importResult").textContent = t("importCollected");
  } catch (e) { $("importResult").textContent = e.message; }
  finally { importing = false; $("collectImport").disabled = $("submitImport").disabled = false; }
});
$("submitImport").addEventListener("click", async () => {
  if (importing) return;
  importing = true;
  $("collectImport").disabled = $("submitImport").disabled = true;
  try {
    if (!$("importLabel").value.trim()) throw new Error(t("importLabelRequired"));
    const data = { label: $("importLabel").value.trim(), note: $("importNote").value,
      authuser: importAuthuser(), cookie: $("importCookie").value };
    if (!data.cookie.trim()) throw new Error(t("importInvalid"));
    $("importResult").textContent = t("processing");
    const result = await chrome.runtime.sendMessage({ type: "import-go", data });
    if (!result?.ok) throw new Error(result?.error || t("importUncertain"));
    // Credentials stay in memory while editing; never persist them in extension storage.
    $("importCookie").value = "";
    $("importResult").textContent = t("importSuccess", result.accountId);
    await renderAccounts();
  } catch (e) { $("importResult").textContent = e.message; }
  finally { importing = false; $("collectImport").disabled = $("submitImport").disabled = false; }
});
$("resetImport").addEventListener("click", async () => {
  if (importing || !confirm(t("importResetConfirm"))) return;
  try {
    const result = await chrome.runtime.sendMessage({ type: "clear-import-intent" });
    $("importResult").textContent = t(result?.ok ? "importResetDone" : "importUncertain");
  } catch { $("importResult").textContent = t("importUncertain"); }
});

$("openOptions").addEventListener("click", () => chrome.runtime.openOptionsPage());
$("saveAccountId").addEventListener("click", saveAccountId);
$("accountLabel").addEventListener("keydown", (e) => {
  if (e.key === "Enter") saveAccountId();
});
$("readCookie").addEventListener("click", () => renderCookie());
$("toggleCookie").addEventListener("click", () => {
  showFullCookie = !showFullCookie;
  updateToggleCookieLabel();
  renderCookie();
});
$("clearLog").addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "clear-log" });
  await renderLog();
});
$("pollNow").addEventListener("click", async () => {
  $("pollNow").textContent = t("checking");
  await chrome.runtime.sendMessage({ type: "poll-now" });
  await refreshAll();
  $("pollNow").textContent = t("pollNow");
});
$("refreshNow").addEventListener("click", async () => {
  if (!confirm(t("confirmRefresh"))) return;
  $("refreshNow").textContent = t("processing");
  await chrome.runtime.sendMessage({ type: "refresh-now" });
  await refreshAll();
  $("refreshNow").textContent = t("refreshNow");
});

document.addEventListener("DOMContentLoaded", () => {
  localizePage();
  $("pluginVersion").textContent = `v${chrome.runtime.getManifest().version}`;
  updateToggleCookieLabel();
  refreshAll();
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.actionLog) renderLog();
  if (area === "local" && changes.geminiLoginAlert) {
    renderLoginAlert();
    renderCookie();
  }
  if (area === "local" && (changes.accountId || changes.accountLabel)) {
    loadAccountId();
    renderAccounts(true);
    renderCookie();
  }
  if (area === "local" && changes.goLastReplacement) {
    renderAccounts(true);
    renderCookie();
  }
});

const PANEL_REFRESH_MS = 15000;
setInterval(() => {
  if (document.visibilityState === "visible") renderAccounts(true);
}, PANEL_REFRESH_MS);

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") refreshAll();
});

chrome.cookies.onChanged.addListener((info) => {
  const n = info.cookie?.name;
  const d = info.cookie?.domain || "";
  if ((n === COOKIE_PSID || n === COOKIE_PSIDTS) && d.includes("google.com")) {
    renderCookie();
    renderLoginAlert();
  }
});
