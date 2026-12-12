"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

// Exercise the real "after date" filter from core.js: the timestamp parser,
// the day boundary, and the per-source candidate helpers. The dashboard must
// read each source's own recorded run date — a run dated before the bound
// disappears, a run on the bound day stays.
const source = fs.readFileSync(path.join(__dirname, "../app/js/core.js"), "utf8");

function load() {
  const start = source.indexOf("let SINCE = null;");
  const end = source.indexOf("// ====", source.indexOf("const whenOfLlamaRow"));
  assert.ok(start > 0 && end > start);
  const slice = source.slice(start, end) + `
    module.exports = { parseWhen, dayStart, dateMatches, dateFilterActive,
      setSince: v => { SINCE = v; }, whenOfDataset, whenOfLlamaRow };
  `;
  const context = { module: { exports: null } };
  vm.runInNewContext(slice, context);
  return context.module.exports;
}

const api = load();
const at = (day) => api.setSince(day);
const reset = () => api.setSince(null);

test("timestamps parse from every shape the sources record", () => {
  // Local time is the basis (same as the day boundary), so build expected
  // values the same way rather than with Date.UTC.
  const local = (...parts) => new Date(...parts).getTime();
  // aider computed.yaml: date + dated directory name
  assert.equal(api.parseWhen("2026-07-11"), local(2026, 6, 11));
  assert.equal(api.parseWhen("2026-07-11-10-51-33--GLM-5.2"), local(2026, 6, 11, 10, 51, 33));
  // llama-benchy.csv: run directory name
  assert.equal(api.parseWhen("20260711-125128"), local(2026, 6, 11, 12, 51, 28));
  // agent-bench / tool-eval / llmprobe manifests: ISO timestamps
  assert.equal(api.parseWhen("2026-12-11T15:33:29"), local(2026, 11, 11, 15, 33, 29));
  assert.equal(api.parseWhen("2026-12-11T14:45:03.363233Z"), local(2026, 11, 11, 14, 45, 3));
});

test("values without a date parse to null, not to an epoch", () => {
  for (const value of [null, undefined, "", "hand-written", "latest", 42]) {
    assert.equal(api.parseWhen(value), null, `parseWhen(${JSON.stringify(value)})`);
  }
});

test("the filter is inert until a day is set", () => {
  reset();
  assert.equal(api.dateFilterActive(), false);
  assert.equal(api.dateMatches("1999-01-01"), true);
  assert.equal(api.dateMatches(""), true);
});

test("a run before the bound is hidden and one on or after it is kept", () => {
  at("2026-10-01");
  assert.equal(api.dateMatches("2026-09-30"), false);
  assert.equal(api.dateMatches("2026-10-01"), true);
  assert.equal(api.dateMatches("2026-10-02"), true);
  assert.equal(api.dateMatches("2026-12-11T15:33:29"), true);
  // Directory names and run stamps compare the same way.
  assert.equal(api.dateMatches("20260930-235959"), false);
  assert.equal(api.dateMatches("20261001-000000"), true);
  assert.equal(api.dateMatches("2026-09-30-23-59-59--old"), false);
  reset();
});

test("the bound day starts at local midnight, so same-day runs pass", () => {
  at("2026-10-01");
  const midnight = api.dayStart("2026-10-01");
  assert.equal(new Date(midnight).getFullYear(), 2026);
  assert.equal(new Date(midnight).getHours(), 0);
  assert.equal(api.dateMatches("2026-10-01T00:00:00"), true);
  assert.equal(api.dateMatches("2026-09-30T23:59:59"), false);
  reset();
});

test("entries with no recorded date are hidden while the filter is active", () => {
  at("2026-10-01");
  assert.equal(api.dateMatches(""), false);
  assert.equal(api.dateMatches(null, undefined), false);
  // Any surviving candidate is enough.
  assert.equal(api.dateMatches("", "2026-11-01"), true);
  reset();
  assert.equal(api.dateMatches(""), true);
});

test("each source exposes the right date candidates", () => {
  assert.equal(api.whenOfDataset({ when: "2026-07-11-10-51-33--GLM" }), "2026-07-11-10-51-33--GLM");
  assert.equal(api.whenOfDataset({ rows: [{ date: "2026-07-11" }] }), "2026-07-11");
  assert.equal(api.whenOfLlamaRow({ date: "2026-06-26", run: "20260626-171532" }), "2026-06-26");
  assert.equal(api.whenOfLlamaRow({ run: "20260626-171532" }), "20260626-171532");
});
