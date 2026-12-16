import { test } from "node:test";
import assert from "node:assert/strict";
import { fetchStatus, submitCookies, checkAccount, getGoReplacement } from "../api.js";
import { createFakeChrome } from "./helpers/fake-chrome.mjs";
import { readAllGeminiCookies } from "../cookies.js";

const cfg = { baseUrl: "http://relay.test", accountLabel: "account-0" };
function setup(t, options = {}) {
  const fake = createFakeChrome({ relay: { go: true, accounts: [
    { id: 12, label: "account-0", note: "my note", authuser: 2, status: "enabled", health: "ok" },
  ] } });
  const saved = { chrome: globalThis.chrome, fetch: globalThis.fetch };
  t.after(() => Object.assign(globalThis, saved));
  globalThis.chrome = fake.chrome;
  const calls = [];
  const reply = (status, body) => ({ ok: status === 200, status, json: async () => body, text: async () => JSON.stringify(body) });
  globalThis.fetch = async (url, init = {}) => {
    const method = init.method || "GET";
    calls.push([method, new URL(url).pathname]);
    if (options.inPlace && method === "PUT" && url.endsWith("/12")) {
      fake.relay.accounts[0].cookie = JSON.parse(init.body).cookie;
      fake.relay.accounts[0].health = "unknown";
      return reply(200, { ok: true, id: 12 });
    }
    if (options.inPlace && method === "PATCH" && url.endsWith("/12")) {
      fake.relay.accounts[0].status = JSON.parse(init.body).status;
      return reply(200, { status: fake.relay.accounts[0].status });
    }
    if (options.deleteFails && method === "DELETE" && url.endsWith("/12")) return reply(500, {});
    if (method === "POST" && url.endsWith("/check") && options.check) {
      if (options.removeOldDuringCheck) fake.relay.accounts = fake.relay.accounts.filter((a) => a.id !== 12);
      return reply(200, options.check);
    }
    const response = await fake.fetch(url, init);
    if (method === "POST" && url.endsWith("/cookies")) {
      if (options.wrongLabel) fake.relay.accounts.at(-1).label = "wrong";
      if (options.newDisabled) fake.relay.accounts.at(-1).status = "disabled";
      if (options.lostResponse) throw new Error("connection lost after creation");
    }
    return response;
  };
  return { fake, calls, options, submit: (config = cfg, cookie = "SAPISID=sample; SID=sample") =>
    submitCookies(config, "12", "P", "T", cookie, "go") };
}

test("Go PUT keeps account ID and proxy binding, then enables a verified disabled account", async (t) => {
  const { fake, calls, submit } = setup(t, { inPlace: true });
  fake.relay.accounts[0].status = "disabled";
  fake.relay.accounts[0].proxy_id = 12;
  const result = await submit({ ...cfg, reenableDisabledGo: true });
  assert.equal(result.ok, true);
  assert.equal(result.accountId, "12");
  assert.equal(fake.relay.accounts[0].proxy_id, 12);
  assert.equal(fake.relay.accounts[0].status, "enabled");
  assert.ok(calls.some(([method, path]) => method === "PUT" && path.endsWith("/12")));
  assert.ok(!calls.some(([method, path]) => method === "POST" && path.endsWith("/cookies")));
  assert.ok(!calls.some(([method]) => method === "DELETE"));
});

test("Go PUT check failure reports detail and leaves the account disabled", async (t) => {
  const { fake, calls, submit } = setup(t, {
    inPlace: true, check: { ok: false, detail: "出口被上游限流", proxy_name: "日本节点" },
  });
  fake.relay.accounts[0].status = "disabled";
  const result = await submit({ ...cfg, reenableDisabledGo: true });
  assert.equal(result.ok, false);
  assert.match(result.error, /出口被上游限流/);
  assert.match(result.error, /日本节点/);
  assert.equal(fake.relay.accounts[0].status, "disabled");
  assert.ok(!calls.some(([method]) => method === "PATCH" || method === "DELETE"));
});

test("Go check marks missing login state separately from proxy errors", async (t) => {
  const { submit, options } = setup(t, {
    inPlace: true, check: { ok: false, detail: "cookie 已失效：页面能打开但没有登录态", proxy_name: "台湾" },
  });
  const expired = await submit();
  assert.equal(expired.loginExpired, true);
  assert.match(expired.error, /台湾/);
  options.check = { ok: false, detail: "出口被上游限流", proxy_name: "台湾" };
  assert.equal((await submit()).loginExpired, false);
});

test("verified replacement keeps label, note and authuser; only then deletes the old ID", async (t) => {
  const { fake, calls, submit } = setup(t);
  const r = await submit();
  assert.equal(r.ok, true);
  assert.equal(r.accountId, "13");
  assert.deepEqual(fake.relay.accounts.map((a) => [a.id, a.label, a.note, a.authuser]), [[13, "account-0", "my note", 2]]);
  assert.ok(calls.findIndex(([m, p]) => m === "DELETE" && p.endsWith("/12")) > calls.findIndex(([, p]) => p.endsWith("/13/check")));
  assert.equal(await getGoReplacement(cfg), null);
});

for (const check of [{ ok: false, detail: "invalid" }, {}, { valid: true }]) {
  test(`non-success Go check ${JSON.stringify(check)} preserves original`, async (t) => {
    const { fake, calls, submit } = setup(t, { check });
    assert.equal((await submit()).ok, false);
    assert.deepEqual(fake.relay.accounts.map((a) => a.id), [12]);
    assert.ok(!calls.some(([m, p]) => m === "DELETE" && p.endsWith("/12")));
  });
}

test("wrong label after POST never deletes original and prevents repeated creation", async (t) => {
  const { calls, submit } = setup(t, { wrongLabel: true });
  assert.equal((await submit()).ok, false);
  assert.equal((await submit()).ok, false);
  assert.equal(calls.filter(([m, p]) => m === "POST" && p.endsWith("/cookies")).length, 1);
  assert.ok(!calls.some(([m]) => m === "DELETE"));
});

test("if original is externally removed during failed check, do not delete the remaining new row", async (t) => {
  const { fake, calls, submit } = setup(t, { check: { ok: false }, removeOldDuringCheck: true });
  assert.equal((await submit()).ok, false);
  assert.deepEqual(fake.relay.accounts.map((a) => a.id), [13]);
  assert.ok(!calls.some(([m]) => m === "DELETE"));
});

test("deletion failure resumes saved replacement without another POST", async (t) => {
  const { fake, calls, options, submit } = setup(t, { deleteFails: true });
  assert.equal((await submit()).ok, false);
  assert.equal(fake.relay.accounts.length, 2);
  options.deleteFails = false;
  const r = await submit();
  assert.equal(r.ok, true);
  assert.equal(r.resumed, true);
  assert.equal(calls.filter(([m, p]) => m === "POST" && p.endsWith("/cookies")).length, 1);
  assert.deepEqual(fake.relay.accounts.map((a) => a.id), [13]);
});

test("lost POST response leaves journal and blocks a second creation", async (t) => {
  const { calls, submit } = setup(t, { lostResponse: true });
  assert.equal((await submit()).ok, false);
  assert.equal((await submit()).ok, false);
  assert.equal(calls.filter(([m, p]) => m === "POST" && p.endsWith("/cookies")).length, 1);
  assert.ok(await getGoReplacement(cfg));
});

test("ambiguous labels do not mutate relay", async (t) => {
  const { fake, calls, submit } = setup(t);
  fake.relay.accounts.push({ ...fake.relay.accounts[0], id: 15 });
  assert.equal((await submit()).ok, false);
  assert.ok(calls.every(([m]) => m === "GET"));
});

test("disabled Go account stays untouched unless restoration is enabled", async (t) => {
  const { fake, calls, submit } = setup(t);
  fake.relay.accounts[0].status = "disabled";
  assert.equal((await submit()).ok, false);
  assert.deepEqual(fake.relay.accounts.map((a) => a.id), [12]);
  assert.ok(calls.every(([method]) => method === "GET"));
});

test("disabled Go account is replaced only after candidate check passes", async (t) => {
  const { fake, calls, submit } = setup(t);
  fake.relay.accounts[0].status = "disabled";
  const result = await submit({ ...cfg, reenableDisabledGo: true });
  assert.equal(result.ok, true);
  assert.deepEqual(fake.relay.accounts.map((a) => [a.id, a.status]), [[13, "enabled"]]);
  assert.ok(calls.findIndex(([method, path]) => method === "DELETE" && path.endsWith("/12")) >
    calls.findIndex(([method, path]) => method === "POST" && path.endsWith("/13/check")));
});

test("failed candidate check preserves disabled Go account", async (t) => {
  const { fake, calls, submit } = setup(t, { check: { ok: false } });
  fake.relay.accounts[0].status = "disabled";
  assert.equal((await submit({ ...cfg, reenableDisabledGo: true })).ok, false);
  assert.deepEqual(fake.relay.accounts.map((a) => [a.id, a.status]), [[12, "disabled"]]);
  assert.ok(!calls.some(([method, path]) => method === "DELETE" && path.endsWith("/12")));
});

test("candidate that remains disabled never replaces the old Go account", async (t) => {
  const { fake, calls, submit } = setup(t, { newDisabled: true });
  fake.relay.accounts[0].status = "disabled";
  assert.equal((await submit({ ...cfg, reenableDisabledGo: true })).ok, false);
  assert.ok(fake.relay.accounts.some((a) => a.id === 12 && a.status === "disabled"));
  assert.ok(!calls.some(([method, path]) => method === "DELETE" && path.endsWith("/12")));
});

test("missing SAPISID does not create a Go account", async (t) => {
  const { calls, submit } = setup(t);
  assert.equal((await submit(cfg, "SID=sample")).ok, false);
  assert.deepEqual(calls, []);
});

test("old panel accountId=account-0 migrates to label binding with current numeric ID", async (t) => {
  const { fake } = setup(t);
  await fake.chrome.storage.local.set({ accountId: "account-0" });
  const oldConfig = { baseUrl: cfg.baseUrl, accountId: "account-0", accountLabel: "" };
  const st = await fetchStatus(oldConfig);
  assert.equal(st.ok, true);
  assert.equal(oldConfig.accountLabel, "account-0");
  assert.equal(fake.stores.local.accountId, "");
  assert.equal(st.accounts.find((a) => a.label === oldConfig.accountLabel).id, "12");
});

test("Go checkAccount interprets ok field", async (t) => {
  setup(t, { check: { ok: false } });
  assert.equal((await checkAccount(cfg, "12", "go")).valid, false);
});

test("Cookie collection preserves complete header including same-name cookies in browser order", async (t) => {
  const { fake } = setup(t);
  fake.chrome.cookies.getAll = async (query) => {
    assert.deepEqual(query, { url: "https://gemini.google.com/app" });
    return [{ name: "SID", value: "first", domain: ".google.com" },
      { name: "SID", value: "second", domain: "gemini.google.com" },
      { name: "NID", value: "extra", domain: ".google.com" },
      { name: "SAPISID", value: "required", domain: ".google.com" }];
  };
  assert.equal(await readAllGeminiCookies(), "SID=first; SID=second; NID=extra; SAPISID=required");
});

test("Go Cookie collection retains extra fields beyond the seven panel inputs", async (t) => {
  const { fake } = setup(t);
  const seven = ["SID", "HSID", "SSID", "APISID", "SAPISID", "__Secure-1PSID", "__Secure-1PSIDTS"];
  fake.chrome.cookies.getAll = async () => [
    ...seven.map((name) => ({ name, value: name, domain: ".google.com" })),
    { name: "__Secure-3PSIDTS", value: "extra", domain: ".google.com" },
  ];
  assert.deepEqual((await readAllGeminiCookies()).split("; ").map((part) => part.split("=")[0]), [...seven, "__Secure-3PSIDTS"]);
});
