"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

// Exercise the actual shared loader used by Overview and the detailed tabs.
const source0 = fs.readFileSync(path.join(__dirname, "../app/js/core.js"), "utf8");
const start = source0.indexOf("const DASHBOARD_JSON = new Map();");
const end = source0.indexOf("async function loadManifest()", start);
assert.ok(start > 0 && end > start);
const source = source0.slice(start, end) + "\nmodule.exports = loadDashboardJson;";
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function loader(fetch) {
  const updates = [];
  const context = { fetch, module: { exports: null }, window: {
    ModelOverview: { updateManifest: (...args) => updates.push(args) },
  } };
  vm.runInNewContext(source, context);
  return { load: context.module.exports, updates };
}
const response = data => ({ ok: true, json: async () => data });
// The loader decodes gzipped manifests in the browser; hand the test context
// the same web globals the page provides.
function gzipLoader(data) {
  const { gzipSync } = require("node:zlib");
  const body = new Response(gzipSync(Buffer.from(JSON.stringify(data)))).body;
  const context = { fetch: async () => ({ ok: true, body }), module: { exports: null },
    window: {}, Response, DecompressionStream };
  vm.runInNewContext(source, context);
  return context.module.exports;
}

test("gzip manifest URLs are decompressed before parsing", async () => {
  const data = { runs: [{ run: "compressed" }] };
  assert.deepEqual(await gzipLoader(data)("_llmprobe-scoreboards/manifest.json.gz"), data);
});

test("a gzip URL without DecompressionStream rejects instead of hanging", async () => {
  const context = { fetch: async () => ({ ok: true, body: null }), module: { exports: null },
    window: {}, Response };
  vm.runInNewContext(source, context);
  await assert.rejects(context.module.exports("x.json.gz"), /cannot decompress gzip/);
});

test("normal and forced requests share one in-flight fetch across tabs", async () => {
  const pending = deferred();
  const requests = [];
  const { load, updates } = loader((...args) => { requests.push(args); return pending.promise; });
  const initial = load("manifest.json");
  const forcedFromOverview = load("manifest.json", true);
  const forcedFromDetails = load("manifest.json", true);
  assert.equal(initial, forcedFromOverview);
  assert.equal(initial, forcedFromDetails);
  assert.equal(requests.length, 1);
  const data = { runs: [{ run: "first" }] };
  pending.resolve(response(data));
  assert.equal(await initial, data);
  assert.equal(updates.length, 1);
  assert.equal(updates[0][0], "manifest.json");
  assert.equal(updates[0][1], data);
  assert.equal(await load("manifest.json"), data);
  assert.equal(requests.length, 1);
});

test("a later reload replaces the cached result, without overlapping reloads", async () => {
  const reload = deferred();
  let requests = 0;
  const { load, updates } = loader(() => ++requests === 1 ? Promise.resolve(response({ generation: 1 })) : reload.promise);
  assert.equal((await load("manifest.json")).generation, 1);
  const overview = load("manifest.json", true);
  const details = load("manifest.json", true);
  assert.equal(overview, details);
  assert.equal(requests, 2);
  reload.resolve(response({ generation: 2 }));
  assert.equal((await overview).generation, 2);
  assert.equal((await details).generation, 2);
  assert.equal((await load("manifest.json")).generation, 2);
  assert.deepEqual(updates.map(([, data]) => data.generation), [1, 2]);
});

test("failed HTTP or JSON requests are evicted, so another tab can retry", async () => {
  for (const bad of [
    { ok: false, status: 404, statusText: "Not Found" },
    { ok: true, json: async () => { throw new Error("invalid JSON"); } },
  ]) {
    let requests = 0;
    const { load, updates } = loader(async () => ++requests === 1 ? bad : response({ valid: true }));
    await assert.rejects(load("manifest.json"));
    assert.equal((await load("manifest.json")).valid, true);
    assert.equal(requests, 2);
    assert.equal(updates.length, 1);
  }
});

test("different source URLs remain independent", async () => {
  const pending = deferred();
  const { load } = loader(async url => url === "slow" ? pending.promise : response({ ready: true }));
  const slow = load("slow");
  assert.equal((await load("fast")).ready, true);
  pending.resolve(response({ slow: true }));
  assert.equal((await slow).slow, true);
});
