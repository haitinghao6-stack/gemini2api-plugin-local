// popup.js（侧边栏）渲染测试：用最小 DOM stub 跑真实的 renderAccounts
import { test } from "node:test";
import assert from "node:assert/strict";
import { createFakeChrome, waitFor } from "./helpers/fake-chrome.mjs";

function fakeDocument() {
  const els = new Map();
  const byId = (id) => {
    if (!els.has(id)) {
      els.set(id, {
        id,
        innerHTML: "",
        textContent: "",
        value: "",
        className: "",
        handlers: {},
        addEventListener(type, fn) { this.handlers[type] = fn; },
        setAttribute() {},
      });
    }
    return els.get(id);
  };
  const listeners = {};
  const document = {
    getElementById: byId,
    querySelectorAll: () => [],
    documentElement: { dataset: {}, lang: "" },
    visibilityState: "visible",
    title: "",
    addEventListener(type, fn) {
      (listeners[type] ||= []).push(fn);
    },
  };
  return { document, byId, listeners };
}

let seq = 0;
test("Go login warning is prominent and suppresses the green Cookie match", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const fake = createFakeChrome({
    local: { baseUrl: "http://relay.test", accountLabel: "account-0", geminiLoginAlert: { kind: "rejected", at: 1 } },
    jar: { "__Secure-1PSID": "sample-psid", "__Secure-1PSIDTS": "sample-ts" },
    relay: { go: true, accounts: [{ id: 12, label: "account-0", status: "enabled", health: "dead" }] },
  });
  const { document, byId, listeners } = fakeDocument();
  const saved = { chrome: globalThis.chrome, fetch: globalThis.fetch, document: globalThis.document };
  t.after(() => Object.assign(globalThis, saved));
  Object.assign(globalThis, { chrome: fake.chrome, fetch: fake.fetch, document });
  await import(new URL(`../popup.js?instance=${++seq}`, import.meta.url).href);
  for (const fn of listeners.DOMContentLoaded || []) fn();
  await waitFor(() => byId("loginAlertTitle").textContent && byId("cookieBody").innerHTML.includes("signed you out"));
  assert.equal(byId("loginAlert").hidden, false);
  assert.doesNotMatch(byId("cookieBody").innerHTML, /Cookie matches/);
  await fake.chrome.storage.local.remove("geminiLoginAlert");
  await waitFor(() => byId("loginAlert").hidden === true);
});

test("Go panel migrates a label stored in accountId and displays the current numeric row", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const fake = createFakeChrome({
    local: { baseUrl: "http://relay.test", accountId: "account-0" },
    jar: { "__Secure-1PSID": "sample-psid", "__Secure-1PSIDTS": "sample-ts" },
    relay: { go: true, accounts: [{ id: 16, label: "account-0", status: "enabled", health: "ok" }] },
  });
  const { document, byId, listeners } = fakeDocument();
  const saved = { chrome: globalThis.chrome, fetch: globalThis.fetch, document: globalThis.document };
  t.after(() => Object.assign(globalThis, saved));
  Object.assign(globalThis, { chrome: fake.chrome, fetch: fake.fetch, document });
  await import(new URL(`../popup.js?instance=${++seq}`, import.meta.url).href);
  for (const fn of listeners.DOMContentLoaded || []) fn();
  await waitFor(() => byId("accounts").innerHTML.includes("<b>16</b>") && byId("cookieBody").innerHTML.includes("account-0"));
  assert.equal(fake.stores.local.accountLabel, "account-0");
  assert.ok(!byId("cookieBody").innerHTML.includes("not found"));
  assert.match(byId("accounts").innerHTML, /account-0/);
});

test("侧边栏：旧中转站仍报 active 但 is_healthy=false 显示红色「会话失效」，≥ 1.6.44 显示「不健康」，其余状态文案不变", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] }); // popup 有 15 秒的刷新 setInterval
  const fake = createFakeChrome({
    local: { baseUrl: "http://relay.test:5918", apiKey: "sk-test" },
    relay: {
      accounts: [
        { id: "acc0", psid: "g.a0****1234", status: "active", is_healthy: false },
        { id: "acc1", psid: "g.a0****5678", status: "active", is_healthy: true },
        { id: "acc2", psid: "g.a0****9999", status: "expired", is_healthy: false },
        { id: "acc3", psid: "g.a0****0000", status: "active" },
        { id: "acc4", psid: "g.a0****4444", status: "active", is_healthy: false, keepalive_mode: "browser" },
        { id: "acc5", psid: "g.a0****5555", status: "expired", is_healthy: false, keepalive_mode: "browser" },
      ],
    },
  });
  const { document, byId, listeners } = fakeDocument();
  const saved = { chrome: globalThis.chrome, fetch: globalThis.fetch, document: globalThis.document };
  const had = { chrome: "chrome" in globalThis, document: "document" in globalThis };
  t.after(() => {
    globalThis.fetch = saved.fetch;
    for (const k of ["chrome", "document"]) {
      if (had[k]) globalThis[k] = saved[k];
      else delete globalThis[k];
    }
  });
  globalThis.chrome = fake.chrome;
  globalThis.fetch = fake.fetch;
  globalThis.document = document;

  await import(new URL(`../popup.js?instance=${++seq}`, import.meta.url).href);
  for (const fn of listeners.DOMContentLoaded || []) fn();
  await waitFor(() => byId("accounts").innerHTML.includes("acc5"));

  const html = byId("accounts").innerHTML;
  const badgeOf = (id) => {
    const m = html.match(new RegExp(`<b>${id}</b>.*?<span class="badge (\\w+)">([^<]*)</span>`, "s"));
    assert.ok(m, `${id} 没渲染出来：${html}`);
    return { cls: m[1], text: m[2] };
  };
  assert.deepEqual(badgeOf("acc0"), { cls: "expired", text: "Session invalid" });
  assert.deepEqual(badgeOf("acc1"), { cls: "active", text: "Active" });
  assert.deepEqual(badgeOf("acc2"), { cls: "expired", text: "Expired" });
  assert.deepEqual(badgeOf("acc3"), { cls: "active", text: "Active" }, "旧服务端没有 is_healthy 字段时照旧显示活动");
  assert.deepEqual(badgeOf("acc4"), { cls: "unhealthy", text: "Unhealthy" }, "≥ 1.6.44 的不健康是中转站自身问题，不是会话失效");
  assert.deepEqual(badgeOf("acc5"), { cls: "expired", text: "Expired" });
  assert.deepEqual(fake.calls.missingI18n, []);
});


test("manual import UI submits a new account and clears credentials on success", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const fake = createFakeChrome({ local: { baseUrl: "http://relay.test" }, relay: { go: true, accounts: [] } });
  const { document, byId } = fakeDocument();
  const saved = { chrome: globalThis.chrome, fetch: globalThis.fetch, document: globalThis.document };
  t.after(() => Object.assign(globalThis, saved));
  const messages = [];
  fake.chrome.runtime.sendMessage = async (msg) => { messages.push(msg); return { ok: true, accountId: "42" }; };
  Object.assign(globalThis, { chrome: fake.chrome, fetch: fake.fetch, document });
  await import(new URL(`../popup.js?instance=${++seq}`, import.meta.url).href);
  byId("importLabel").value = "new";
  byId("importNote").value = "note";
  byId("importAuthuser").value = "2";
  byId("importCookie").value = "SAPISID=x; SIDCC=extra";
  await byId("submitImport").handlers.click();
  assert.deepEqual(messages, [{ type: "import-go", data: { label: "new", note: "note", authuser: 2, cookie: "SAPISID=x; SIDCC=extra" } }]);
  assert.equal(byId("importCookie").value, "");
  assert.match(byId("importResult").textContent, /42/);
  assert.equal(byId("submitImport").disabled, false);
  assert.equal(fake.stores.local.accountLabel, undefined);
});

test("manual import UI rejects invalid account index without sending", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const fake = createFakeChrome();
  const { document, byId } = fakeDocument();
  const saved = { chrome: globalThis.chrome, fetch: globalThis.fetch, document: globalThis.document };
  t.after(() => Object.assign(globalThis, saved));
  let sent = 0;
  fake.chrome.runtime.sendMessage = async () => { sent++; };
  Object.assign(globalThis, { chrome: fake.chrome, fetch: fake.fetch, document });
  await import(new URL(`../popup.js?instance=${++seq}`, import.meta.url).href);
  byId("importLabel").value = "new";
  byId("importAuthuser").value = "10";
  byId("importCookie").value = "SAPISID=x";
  await byId("submitImport").handlers.click();
  assert.equal(sent, 0);
  assert.match(byId("importResult").textContent, /0 to 9/);
});


test("manual import UI rejects whitespace label without sending to background", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const fake = createFakeChrome();
  const { document, byId } = fakeDocument();
  const saved = { chrome: globalThis.chrome, fetch: globalThis.fetch, document: globalThis.document };
  t.after(() => Object.assign(globalThis, saved));
  let sent = 0;
  fake.chrome.runtime.sendMessage = async () => { sent++; };
  Object.assign(globalThis, { chrome: fake.chrome, fetch: fake.fetch, document });
  await import(new URL(`../popup.js?instance=${++seq}`, import.meta.url).href);
  byId("importLabel").value = "   ";
  byId("importAuthuser").value = "0";
  byId("importCookie").value = "SAPISID=x";
  await byId("submitImport").handlers.click();
  assert.equal(sent, 0);
  assert.match(byId("importResult").textContent, /label/);
  assert.equal(byId("importCookie").value, "SAPISID=x");
});
