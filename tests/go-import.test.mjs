import { test } from "node:test";
import assert from "node:assert/strict";
import { importGoAccount, clearGoImport } from "../api.js";
import { readAllGeminiCookies, readImportCookies } from "../cookies.js";
import { createFakeChrome, loadBackground, drainInstances } from "./helpers/fake-chrome.mjs";

const cfg = { baseUrl: "http://relay.test/", apiKey: "key", accountLabel: "existing" };
const data = { label: " new ", note: " note ", authuser: 2,
  cookie: " SID=path; SID=root; SAPISID=abc==; SIDCC=cc; __Secure-1PAPISID=extra; EMPTY= " };
function setup(t, options = {}) {
  const fake = createFakeChrome({ local: cfg, relay: { go: true, accounts: [
    { id: 12, label: "existing", note: "old", status: "enabled", health: "ok", proxy_id: 8, authuser: 1, cookie: "SAPISID=old" },
  ] }, ...options });
  const saved = { chrome: globalThis.chrome, fetch: globalThis.fetch };
  Object.assign(globalThis, { chrome: fake.chrome, fetch: fake.fetch });
  t.after(async () => { await drainInstances(fake.instances); Object.assign(globalThis, saved); });
  return fake;
}

test("panel-equivalent import preserves full raw header and old row; POST only, no PUT/DELETE/check/keepalive", async (t) => {
  const fake = setup(t);
  const original = structuredClone(fake.relay.accounts[0]);
  const result = await importGoAccount(cfg, data);
  assert.equal(result.ok, true);
  assert.equal(result.accountId, "13");
  assert.deepEqual(fake.relay.accounts[0], original);
  const writes = fake.calls.fetch.filter((c) => c.method !== "GET");
  assert.deepEqual(writes.map((c) => [c.method, c.path]), [["POST", "/admin/api/cookies"]]);
  assert.deepEqual(JSON.parse(writes[0].body), { ...data, label: "new", note: "note", cookie: data.cookie.trim() });
  assert.equal(writes[0].headers.Authorization, "Bearer key");
  assert.equal(writes[0].headers["X-Gemini2API-Keepalive"], undefined);
  assert.equal(fake.stores.local.accountLabel, "existing");
  assert.ok(!JSON.stringify(fake.stores).includes("abc=="));
});

test("unique labels and JSON cookie payload use the panel POST contract", async (t) => {
  const fake = setup(t);
  for (const label of ["new-a", "new-b"]) {
    const cookie = JSON.stringify({ SAPISID: "x", SIDCC: "cc", EXTRA: "v" });
    const result = await importGoAccount(cfg, { label, cookie });
    assert.equal(result.ok, true);
    assert.deepEqual(JSON.parse(fake.calls.fetch.at(-1).body), { label, note: "", authuser: 0, cookie });
  }
  assert.equal(fake.relay.accounts.length, 3);
});

test("lost POST response blocks another creation across reload until explicit resolution", async (t) => {
  const fake = setup(t);
  globalThis.fetch = async (url, init) => {
    const response = await fake.fetch(url, init);
    if (init?.method === "POST") throw new Error("response lost after commit");
    return response;
  };
  assert.equal((await importGoAccount(cfg, data)).uncertain, true);
  const { importGoAccount: reloaded } = await import(new URL("../api.js?import-restart", import.meta.url));
  assert.equal((await reloaded(cfg, data)).uncertain, true);
  assert.equal(fake.relay.accounts.length, 2);
  assert.equal(fake.calls.fetch.filter((c) => c.method === "POST").length, 1);
  assert.ok(!JSON.stringify(fake.stores).includes("abc=="));
  await clearGoImport(cfg);
  assert.equal(fake.relay.accounts.length, 2); // resolving itself never mutates server
});

for (const status of [500, 502]) {
  test(`ambiguous HTTP ${status} does not automatically retry`, async (t) => {
    const fake = setup(t);
    globalThis.fetch = async (url, init) => init?.method === "POST"
      ? { ok: false, status } : fake.fetch(url, init);
    assert.equal((await importGoAccount(cfg, data)).uncertain, true);
    assert.equal((await importGoAccount(cfg, data)).uncertain, true);
  });
}

test("400 rejection unlocks a corrected manual attempt; does not expose response credentials", async (t) => {
  const fake = setup(t);
  globalThis.fetch = async (url, init) => init?.method === "POST"
    ? { ok: false, status: 400, text: async () => "SAPISID=secret" } : fake.fetch(url, init);
  const rejected = await importGoAccount(cfg, data);
  assert.equal(rejected.ok, false);
  assert.ok(!rejected.error.includes("secret"));
  globalThis.fetch = fake.fetch;
  assert.equal((await importGoAccount(cfg, data)).ok, true);
});

test("malformed success response locks uncertain import", async (t) => {
  const fake = setup(t);
  globalThis.fetch = async (url, init) => init?.method === "POST"
    ? { ok: true, json: async () => ({}) } : fake.fetch(url, init);
  assert.equal((await importGoAccount(cfg, data)).uncertain, true);
  assert.equal((await importGoAccount(cfg, data)).uncertain, true);
});

test("bad account index, empty input and failed probe never send POST", async (t) => {
  const fake = setup(t);
  for (const authuser of [-1, 10, 1.5, "2"]) assert.equal((await importGoAccount(cfg, { ...data, authuser })).ok, false);
  assert.equal((await importGoAccount(cfg, { ...data, cookie: " " })).ok, false);
  fake.relay.go = false;
  assert.equal((await importGoAccount(cfg, data)).ok, false);
  assert.ok(fake.calls.fetch.every((c) => c.method === "GET"));
});

test("collection uses account path and matching tab store, keeps duplicates/extras/empty values, excludes partitioned cookies", async (t) => {
  const fake = setup(t, { tabs: [{ id: 31, active: true }] });
  fake.chrome.cookies.getAllCookieStores = async () => [{ id: "wrong", tabIds: [5] }, { id: "profile", tabIds: [31] }];
  fake.chrome.cookies.getAll = async (query) => {
    assert.deepEqual(query, { url: "https://gemini.google.com/u/2/app", storeId: "profile" });
    return [{ name: "SID", value: "path" }, { name: "SID", value: "root" },
      { name: "SIDCC", value: "extra" }, { name: "EMPTY", value: "" },
      { name: "PART", value: "isolated", partitionKey: { topLevelSite: "https://example.com" } }];
  };
  assert.equal(await readImportCookies(2), "SID=path; SID=root; SIDCC=extra; EMPTY=");
});

test("missing Gemini tab/store fails instead of silently reading another profile", async (t) => {
  const fake = setup(t, { tabs: [] });
  await assert.rejects(readImportCookies(), /Gemini tab/);
  fake.chrome.tabs.query = async () => [{ id: 999 }];
  await assert.rejects(readImportCookies(), /cookie store/);
  await assert.rejects(readAllGeminiCookies({ authuser: 10 }), /authuser/);
});

test("background serializes simultaneous imports and persistent journal blocks second POST after response loss", async (t) => {
  const fake = setup(t);
  await loadBackground(fake);
  const baseFetch = fake.fetch;
  globalThis.fetch = async (url, init) => {
    const response = await baseFetch(url, init);
    if (init?.method === "POST") throw new Error("lost response");
    return response;
  };
  const listener = fake.events.message.fns.at(-1);
  const send = () => new Promise((resolve) => listener({ type: "import-go", data }, {}, resolve));
  const results = await Promise.all([send(), send()]);
  assert.ok(results.every((r) => !r.ok));
  assert.equal(fake.relay.accounts.length, 2);
});


test("blank labels are rejected before any request or intent journal", async (t) => {
  const fake = setup(t);
  for (const label of ["", "   ", "\t\n", null, 123]) {
    const result = await importGoAccount(cfg, { ...data, label });
    assert.equal(result.ok, false);
    assert.match(result.error, /label/);
  }
  assert.equal(fake.calls.fetch.length, 0);
  assert.equal(Object.keys(fake.stores.local).some((key) => key.startsWith("goImport:")), false);
});

test("duplicate labels including disabled rows are rejected without writes; existing cookies stay intact", async (t) => {
  const fake = setup(t);
  fake.relay.accounts.push({ id: 20, label: " disabled ", status: "disabled", cookie: "SAPISID=kept" });
  const original = structuredClone(fake.relay.accounts);
  for (const label of ["existing", " existing ", "disabled"]) {
    const result = await importGoAccount(cfg, { ...data, label });
    assert.equal(result.ok, false);
    assert.match(result.error, /already exists/);
  }
  assert.deepEqual(fake.relay.accounts, original);
  assert.ok(fake.calls.fetch.every((call) => call.method === "GET"));
  assert.equal(Object.keys(fake.stores.local).some((key) => key.startsWith("goImport:")), false);
});

test("serialized repeated import of one label creates just one account", async (t) => {
  const fake = setup(t);
  await loadBackground(fake);
  const listener = fake.events.message.fns.at(-1);
  const send = () => new Promise((resolve) => listener({ type: "import-go", data }, {}, resolve));
  const results = await Promise.all([send(), send()]);
  assert.equal(results.filter((result) => result.ok).length, 1);
  assert.equal(fake.calls.fetch.filter((call) => call.method === "POST").length, 1);
  assert.equal(fake.relay.accounts.length, 2);
});
