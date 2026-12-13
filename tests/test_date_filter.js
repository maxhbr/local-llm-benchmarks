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
      setSince: v => { SINCE = v; },
      hiDateMatch, hiDateActive, setHiSince: v => { HI_SINCE = v; },
      whenOfDataset, whenOfLlamaRow };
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

// --- the highlight half -------------------------------------------------
// The Highlight group fades instead of hiding, so it has its own bound: the
// two must stay independent (a filter bound must not fade, a highlight bound
// must not hide).

test("the highlight bound is independent of the filter bound", () => {
  reset();
  api.setHiSince(null);
  assert.equal(api.hiDateActive(), false);
  assert.equal(api.dateFilterActive(), false);

  api.setHiSince("2026-10-01");
  assert.equal(api.hiDateActive(), true);
  assert.equal(api.dateFilterActive(), false, "a highlight bound must not filter");

  api.setSince("2026-12-01");
  api.setHiSince(null);
  assert.equal(api.hiDateActive(), false);
  assert.equal(api.dateFilterActive(), true, "a filter bound must not highlight");
  reset();
});

test("the highlight keeps runs on or after its bound and fades older ones", () => {
  reset();
  api.setHiSince("2026-10-01");
  assert.equal(api.hiDateMatch("2026-09-30"), false);
  assert.equal(api.hiDateMatch("2026-10-01"), true);
  assert.equal(api.hiDateMatch("2026-12-11T15:33:29"), true);
  assert.equal(api.hiDateMatch("20260930-235959"), false);
  assert.equal(api.hiDateMatch("2026-10-01-00-00-00--new"), true);
  // Same unknown-date rule as the filter: cannot be shown to be inside.
  assert.equal(api.hiDateMatch(""), false);
  api.setHiSince(null);
  assert.equal(api.hiDateMatch(""), true);
  reset();
});

// --- dimmed(): the only place a bound becomes "fade", never "hide" -----
test("dimmed() fades runs outside the highlight date and nothing else", () => {
  // core.js is one scope, so slice from the highlight state through the end of
  // the date block; everything in between only defines unrelated helpers.
  const from = source.indexOf("let GPU_HI = null;");
  const to = source.indexOf("const whenOfLlamaRow");
  const end = source.indexOf("\n", source.indexOf(";", to)) + 1;
  assert.ok(from > 0 && end > from);
  const body = source.slice(from, end).replace(/^(const|let) /gm, "var ");
  // The bit/text highlight predicates live above this slice; at their default
  // (unnarrowed) they match everything, which is all this test needs.
  const context = { module: { exports: null } };
  vm.runInNewContext(`
    var hiBitActive = () => false, hiBitsMatch = () => true;
    var hiTextActive = () => false, hiTextMatch = () => true;
  ` + body + `
    module.exports = { dimmed, setHiSince: v => { HI_SINCE = v; } };
  `, context);
  const { dimmed, setHiSince } = context.module.exports;

  setHiSince(null);
  assert.equal(dimmed("other", 4, "2020-01-01", "m"), false, "inert at defaults");

  setHiSince("2026-10-01");
  assert.equal(dimmed("other", 4, "2026-11-01", "m"), false);
  assert.equal(dimmed("other", 4, "2026-09-01", "m"), true, "older run fades");
  assert.equal(dimmed("other", 4, "", "m"), true, "unknown date fades");
  // A caller with no run to judge (bare model name) is unaffected.
  assert.equal(dimmed("other", 4, undefined, "m"), false);
});
