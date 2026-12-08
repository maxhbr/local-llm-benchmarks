"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { buildRows, create } = require("../benchmarks/overview.js");

const FOLDER = "rtx5090-Model-Q4_K_M";
const MODEL = "rtx5090:Model-Q4_K_M";
const RUN = "20261001-120000";
const TS = "2026-10-01T12:00:00";
const PROBE_CELLS = {
  conformance: "probeConformance", capability: "probeCapability",
  agentic: "probeAgentic", fidelity: "probeFidelity",
};

// These are dashboard inputs, not raw YAML/CSV or raw benchmark responses:
// DATASETS has cumulative rows, LLAMA_ROWS has parsed numeric columns, and
// optional sources are the normalized records in each manifest's runs array.
function aider(overrides = {}) {
  return {
    folder: FOLDER, model: `openai/${MODEL}`, path: `${FOLDER}/aider.computed.yaml`,
    editFormat: "whole",
    rows: [{ test_cases: 10, pass_rate_1: 20, pass_rate_2: 40, seconds_per_case: 3, dirname: RUN }],
    ...overrides,
  };
}
function llama(overrides = {}) {
  return { model: MODEL, test: "pp2048", depth: "d0", concurrency: 1, "t/s": 100, "t/s_err": 2, ...overrides };
}
function agent(overrides = {}) {
  return {
    run: RUN, ts: TS, host: "rtx5090", model: "Model-Q4_K_M", raw_key: MODEL,
    final_success_rate: 0.5, json_valid_rate: 1, runs_n: 5, error_count: 0,
    ...overrides,
  };
}
function toolEval(overrides = {}) {
  return {
    folder: FOLDER, model: MODEL, run: RUN, ts: TS,
    report: {
      comparable_score: 33, final_score: 97, total_points: 45, max_points: 70,
      completion_rate: 50.7, median_turn_ms: 250, status: "completed",
      scenarios_run: 35, scenarios: [{ id: "TC-01" }],
    },
    ...overrides,
  };
}
function probe(overrides = {}) {
  return {
    folder: FOLDER, model: MODEL, run: RUN, ts: TS, depth: "default", status: "completed", complete: true,
    report: {
      run: { depth: "default", phases: Object.fromEntries(
        Object.keys(PROBE_CELLS).map(name => [name, { status: "measured" }])) },
      conformance: { pct: 90, total: 10 },
      capability: { pct: 75, categories: [{ category: "tool-selection", total: 4 }] },
      agentic: { pct: 50, total: 2 },
      fidelity: { pct: 95, items: 24, slices: [{ id: "correctness", measured: true }] },
    },
    ...overrides,
  };
}
function onlyRow(sources, settings) {
  const rows = buildRows(sources, settings);
  assert.equal(rows.length, 1);
  return rows[0];
}
function deepFreeze(value) {
  if (value && typeof value === "object") {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
}
function permutations(items) {
  if (!items.length) return [[]];
  return items.flatMap((item, i) => permutations(items.filter((_, j) => i !== j)).map(rest => [item, ...rest]));
}

test("buildRows accepts empty/missing source arrays", () => {
  assert.deepEqual(buildRows(), []);
  assert.deepEqual(buildRows({}), []);
  assert.deepEqual(buildRows({ aider: null, llama: {}, agent: undefined, toolEval: false, llmprobe: "" }), []);
});

test("source identities are a union, including TOOL-EVAL-only and llmprobe-only models", () => {
  const sources = {
    aider: [aider({ folder: "aider-only" })],
    llama: [llama({ model: "llama-only" })],
    agent: [agent({ raw_key: "agent-only" })],
    toolEval: [toolEval({ folder: "tool-only" })],
    llmprobe: [probe({ folder: "probe-only" })],
  };
  const rows = buildRows(sources);
  assert.deepEqual(rows.map(r => r.key), ["agent-only", "aider-only", "llama-only", "probe-only", "tool-only"]);
  for (const [source, key] of Object.entries({ aider: "aider-only", llama: "llama-only", agent: "agent-only", toolEval: "tool-only", llmprobe: "probe-only" })) {
    const row = rows.find(r => r.key === key);
    assert.equal(row.toolCount, 1, source);
    assert.deepEqual(Object.keys(row.tools), [source]);
  }
  const toolOnly = rows.find(r => r.key === "tool-only");
  assert.equal(toolOnly.cells.comp.value, 33);
  assert.equal(toolOnly.cells.aider, undefined, "absent tools must not manufacture zero scores");
});

test("filesystem slug / API alias merges the same setup across all five sources", () => {
  const row = onlyRow({
    aider: [aider()], llama: [llama(), llama({ test: "tg128", "t/s": 20 })],
    agent: [agent()], toolEval: [toolEval()], llmprobe: [probe()],
  });
  assert.equal(row.key, FOLDER);
  assert.equal(row.gpu, "rtx5090");
  assert.equal(row.toolCount, 5);
  assert.deepEqual(Object.keys(row.tools).sort(), ["agent", "aider", "llama", "llmprobe", "toolEval"]);
  for (const name of [FOLDER, MODEL, `openai/${MODEL}`, "Model-Q4_K_M"]) assert.ok(row.names.includes(name), name);
  assert.equal(new Set(row.names).size, row.names.length);
  assert.equal(row.cells.aider.href, `${FOLDER}/aider.computed.yaml`);
  assert.equal(row.cells.pp2048.href, `${FOLDER}/llama-benchy.md`);
  assert.equal(row.cells.agent.href, `_agent-bench-scoreboards/${RUN}/scoreboard.json`);
  assert.equal(row.cells.comp.href, `${FOLDER}/tool-eval-bench/${RUN}/result.json`);
  assert.equal(row.cells.probeConformance.href, `${FOLDER}/llmprobe/${RUN}/result.json`);
});

test("aliases stay distinct even with the same underlying model; backend, quantization and case are not fuzzy-merged", () => {
  const aliases = [
    "gfx1151-Model-Q4_K_M-rocm", "gfx1151-Model-Q4_K_M-vulkan",
    "gfx1151-Model-Q5_K_M-rocm", "gfx1151-model-Q4_K_M-rocm",
    "gfx1151-Model-Q4_K_M-rocm-dry",
  ];
  const sharedModel = "gfx1151:Model-Q4_K_M";
  const sources = {
    aider: aliases.map(folder => aider({ folder, model: `openai/${sharedModel}`, path: `${folder}/aider.computed.yaml` })),
    toolEval: aliases.map(folder => toolEval({ folder, model: sharedModel })),
    llmprobe: aliases.map(folder => probe({ folder, model: sharedModel })),
  };
  const rows = buildRows(sources);
  assert.equal(rows.length, aliases.length);
  assert.deepEqual(new Set(rows.map(r => r.key)), new Set(aliases));
  for (const row of rows) {
    assert.equal(row.gpu, "gfx1151");
    assert.equal(row.toolCount, 3);
  }
});

test("known GPU prefixes include API names and backend-qualified hosts, but not infix/near matches", () => {
  const cases = [
    [{ aider: [aider({ folder: "alias", model: "openai/gfx1151:Model" })] }, "gfx1151"],
    [{ aider: [aider({ folder: "gfx1151-vulkan-Model", model: "openai/Model" })] }, "gfx1151"],
    [{ llama: [llama({ model: "rtx5090-vllm-dockerized:Model" })] }, "rtx5090"],
    [{ agent: [agent({ raw_key: "gfx1151-vulkan:Model", host: "gfx1151-vulkan", model: "Model" })] }, "gfx1151"],
    [{ agent: [agent({ raw_key: undefined, host: "gfx1151", model: "Model" })] }, "gfx1151"],
    [{ toolEval: [toolEval({ folder: "rtx5090-rocm-Model", model: "Model" })] }, "rtx5090"],
    [{ llmprobe: [probe({ folder: "remote-Model", model: "openai/gfx1151:Model" })] }, "gfx1151"],
    [{ llama: [llama({ model: "remote-gfx1151-Model" })] }, "other"],
    [{ llama: [llama({ model: "gfx11510-Model" })] }, "other"],
    [{ agent: [agent({ raw_key: "localhost:Model", host: "localhost", model: "Model" })] }, "other"],
  ];
  for (const [sources, expected] of cases) assert.equal(onlyRow(sources).gpu, expected, JSON.stringify(sources));
});

for (const [latest, older] of [
  ["20261002-000001", "2026-10-01T23:59:59.999Z"],
  ["2026-10-02T00:00:02", "20261002-000001"],
  ["2026-10-02T02:00:02+02:00", "2026-10-02T00:00:01Z"],
]) {
  test(`all scored tools choose latest, not best or input order (${latest})`, () => {
    const definitions = [
      ["aider", "aider", (when, score) => aider({ rows: [{ test_cases: 10, pass_rate_2: score, dirname: when }] })],
      ["agent", "agent", (when, score) => agent({ ts: when, final_success_rate: score / 100 })],
      ["toolEval", "comp", (when, score) => toolEval({ ts: when, report: { comparable_score: score } })],
      ["llmprobe", "probeConformance", (when, score) => {
        const r = probe({ ts: when });
        r.report.conformance.pct = score;
        return r;
      }],
    ];
    for (const [source, key, make] of definitions) {
      for (const records of permutations([make(latest, 12), make(older, 99), make("unknown date", 100)])) {
        const row = onlyRow({ [source]: records });
        assert.equal(row.cells[key].value, 12, source);
        assert.equal(row.tools[source].when, latest, source);
      }
    }
  });
}

test("manifest tools fall back to directory run timestamps when ts is absent", () => {
  for (const [source, key, make] of [
    ["agent", "agent", (run, score) => agent({ ts: undefined, run, final_success_rate: score / 100 })],
    ["toolEval", "comp", (run, score) => toolEval({ ts: undefined, run, report: { comparable_score: score } })],
    ["llmprobe", "probeConformance", (run, score) => {
      const r = probe({ ts: undefined, run });
      r.report.conformance.pct = score;
      return r;
    }],
  ]) {
    for (const runs of permutations([make("20261002-090001", 0), make("20260930-235959", 100)])) {
      assert.equal(onlyRow({ [source]: runs }).cells[key].value, 0, source);
    }
  }
});

test("Aider displays the final cumulative row, not an early/best score or an average", () => {
  const row = onlyRow({ aider: [aider({ rows: [
    { test_cases: 2, pass_rate_1: 100, pass_rate_2: 100, seconds_per_case: 1, dirname: RUN },
    { test_cases: 8, pass_rate_1: 75, pass_rate_2: 75, seconds_per_case: 2, dirname: RUN },
    { test_cases: 10, pass_rate_1: 10, pass_rate_2: 20, seconds_per_case: 9, dirname: RUN },
  ] })] });
  assert.equal(row.cells.aider.value, 20);
  assert.equal(row.cells.aiderFirst.value, 10);
  assert.equal(row.cells.aiderCases.value, 10);
  assert.equal(row.cells.aiderSeconds.value, 9);
  assert.equal(row.cells.aiderFormat.value, "whole");
  assert.match(row.cells.aider.tip, /whole.*10 cases/);
});

test("Aider any/whole/diff selects the latest matching format without mutating frozen inputs", () => {
  function dataset(format, when, score, suffix = "") {
    return aider({
      editFormat: format, path: `${FOLDER}/aider-${format}${suffix}.computed.yaml`,
      rows: [{ test_cases: 10, pass_rate_2: score, date: when }],
    });
  }
  const sources = {
    aider: [dataset("diff", "2026-10-03T12:00:00Z", 15), dataset("whole", "20261002-120000", 25),
      dataset("diff", "2026-10-01T12:00:00", 99, "-old")],
    llama: [llama()], agent: [agent()], toolEval: [toolEval()], llmprobe: [probe()],
  };
  const before = structuredClone(sources);
  deepFreeze(sources);
  for (const [aiderFormat, expected, format] of [["any", 15, "diff"], ["whole", 25, "whole"], ["diff", 15, "diff"]]) {
    const settings = deepFreeze({ aiderFormat, depth: "d0", concurrency: 1 });
    const row = onlyRow(sources, settings);
    assert.equal(row.cells.aider.value, expected);
    assert.equal(row.cells.aiderFormat.value, format);
    assert.equal(row.toolCount, 5);
  }
  assert.deepEqual(sources, before);
  const row = onlyRow({ aider: [aider()] }, { aiderFormat: "diff" });
  assert.equal(row.cells.aider, undefined);
  assert.equal(row.toolCount, 0, "a nonmatching format preserves source identity, not a measurement");
});

test("pp2048/tg128 use exactly the selected depth and concurrency, never a best/fallback setting", () => {
  const sources = { llama: [
    llama({ "t/s": 999 }), llama({ test: "tg128", "t/s": 888 }),
    llama({ depth: "d8192", concurrency: 2, "t/s": 0 }),
    llama({ depth: "d8192", concurrency: 4, test: "tg128", "t/s": 777 }),
    llama({ depth: "d8192", concurrency: 2, test: "pp512", "t/s": 9999 }),
  ] };
  const selected = onlyRow(sources, { depth: "d8192", concurrency: "2" });
  assert.equal(selected.cells.pp2048.value, 0);
  assert.equal(selected.cells.tg128, undefined, "no tg128 exists at the selected pair");
  assert.match(selected.cells.pp2048.tip, /d8192.*concurrency 2/);
  assert.equal(onlyRow(sources, { depth: "d8192", concurrency: 2 }).cells.pp2048.value, 0);
  const defaults = onlyRow(sources);
  assert.equal(defaults.cells.pp2048.value, 999);
  assert.equal(defaults.cells.tg128.value, 888);
  const absent = onlyRow(sources, { depth: "d16384", concurrency: 4 });
  assert.deepEqual(absent.cells, {});
  assert.equal(absent.toolCount, 0);
});

test("llama's last matching parsed CSV record wins, not its largest throughput", () => {
  const row = onlyRow({ llama: [llama({ "t/s": 1000 }), llama({ "t/s": 0 }), llama({ test: "tg128", "t/s": 7 })] });
  assert.equal(row.cells.pp2048.value, 0);
  assert.equal(row.cells.tg128.value, 7);
});

for (const value of [0, undefined, null, "", "0", "12.5", NaN, Infinity, -Infinity, true, {}]) {
  test(`numeric cells preserve zero but reject missing/invalid values (${typeof value}: ${String(value)})`, () => {
    const p = probe();
    for (const phase of Object.keys(PROBE_CELLS)) p.report[phase].pct = value;
    const row = onlyRow({
      aider: [aider({ rows: [{ test_cases: value, pass_rate_1: value, pass_rate_2: value, seconds_per_case: value }] })],
      llama: [llama({ "t/s": value }), llama({ test: "tg128", "t/s": value })],
      agent: [agent({ final_success_rate: value, json_valid_rate: value })],
      toolEval: [toolEval({ report: { comparable_score: value, completion_rate: value, median_turn_ms: value } })],
      llmprobe: [p],
    });
    const expected = value === 0 ? 0 : null;
    for (const key of ["aider", "aiderFirst", "aiderCases", "aiderSeconds", "pp2048", "tg128", "agent", "agentJson",
      "comp", "completion", "toolLatency", ...Object.values(PROBE_CELLS)]) {
      assert.equal(row.cells[key].value, expected, key);
    }
  });
}

test("agent normalized 0..1 rates are displayed as percentages", () => {
  for (const rate of [0, 0.375, 1]) {
    const row = onlyRow({ agent: [agent({ final_success_rate: rate, json_valid_rate: rate })] });
    assert.equal(row.cells.agent.value, rate * 100);
    assert.equal(row.cells.agentJson.value, rate * 100);
    assert.match(row.cells.agent.tip, /5 trials.*0 errors/);
  }
});

test("TOOL-EVAL uses comparable_score, not final/raw score or a recalculated subset score", () => {
  const row = onlyRow({ toolEval: [toolEval()] });
  assert.equal(row.cells.comp.value, 33);
  assert.equal(row.cells.completion.value, 50.7);
  assert.equal(row.cells.toolLatency.value, 250);
  assert.equal(row.cells.comp.partial, true);
  assert.match(row.cells.comp.tip, /138.*fixed full-suite denominator/);
  assert.equal(onlyRow({ toolEval: [toolEval({ report: { final_score: 97, raw_score: 99, total_points: 45, max_points: 70 } })] }).cells.comp.value, null);
  for (const [completion, partial] of [[0, true], [100, false], [null, false]]) {
    const full = onlyRow({ toolEval: [toolEval({ report: { comparable_score: 0, completion_rate: completion } })] });
    assert.equal(full.cells.comp.value, 0);
    assert.equal(full.cells.comp.partial, partial);
  }
});

test("llmprobe measured cards use percentages without scaling; capability and fidelity have native counts", () => {
  const row = onlyRow({ llmprobe: [probe()] });
  for (const [phase, expected] of Object.entries({ conformance: 90, capability: 75, agentic: 50, fidelity: 95 })) {
    const cell = row.cells[PROBE_CELLS[phase]];
    assert.equal(cell.value, expected, phase);
    assert.equal(cell.partial, false, phase);
    assert.match(cell.tip, new RegExp(`${phase}: measured`));
  }
});

test("llmprobe unmeasured/missing scope must not expose plausible card percentages", () => {
  for (const status of [undefined, "not-run", "failed", "unavailable"]) {
    const p = probe();
    p.report.run.phases = Object.fromEntries(Object.keys(PROBE_CELLS).map(name => [name, status ? { status } : {}]));
    const row = onlyRow({ llmprobe: [p] });
    for (const key of Object.values(PROBE_CELLS)) {
      assert.equal(row.cells[key].value, null, `${status}: ${key}`);
      assert.equal(row.cells[key].partial, true, `${status}: ${key}`);
    }
  }
  for (const report of [{}, { run: { phases: {} } }, { conformance: { pct: 100, total: 10 } }]) {
    const row = onlyRow({ llmprobe: [probe({ report })] });
    for (const key of Object.values(PROBE_CELLS)) assert.equal(row.cells[key].value, null, key);
  }
});

test("llmprobe empty/unmeasured cards are missing, not a measured zero or stale percentage", () => {
  const variants = [
    { conformance: { pct: 100, total: 0 }, capability: { pct: 100, categories: [] }, agentic: { pct: 100, total: 0 }, fidelity: { pct: 100, items: 24, slices: [{ measured: false }] } },
    { conformance: { pct: 100 }, capability: { pct: 100 }, agentic: { pct: 100 }, fidelity: { pct: 100, items: 0, slices: [{ measured: true }] } },
    { conformance: undefined, capability: undefined, agentic: undefined, fidelity: undefined },
  ];
  for (const cards of variants) {
    const p = probe();
    Object.assign(p.report, cards);
    const row = onlyRow({ llmprobe: [p] });
    for (const key of Object.values(PROBE_CELLS)) assert.equal(row.cells[key].value, null, key);
  }
});

test("llmprobe partial/interrupted measured phases retain values and mark partial results", () => {
  for (const status of ["partial", "interrupted"]) {
    const p = probe();
    for (const phase of Object.keys(PROBE_CELLS)) p.report.run.phases[phase] = { status, reason: "budget exhausted" };
    const row = onlyRow({ llmprobe: [p] });
    for (const [phase, key] of Object.entries(PROBE_CELLS)) {
      assert.equal(row.cells[key].value, p.report[phase].pct);
      assert.equal(row.cells[key].partial, true);
      assert.match(row.cells[key].tip, /budget exhausted/);
    }
  }
});

test("llmprobe incomplete runs/reports flag even otherwise measured phases", () => {
  for (const [complete, incomplete] of [[false, false], [undefined, false], [true, true]]) {
    const p = probe({ complete });
    p.report.incomplete = incomplete;
    const row = onlyRow({ llmprobe: [p] });
    for (const [phase, key] of Object.entries(PROBE_CELLS)) {
      assert.equal(row.cells[key].value, p.report[phase].pct);
      assert.equal(row.cells[key].partial, true, `${complete}/${incomplete}: ${key}`);
    }
  }
});

test("quick llmprobe may be complete for its scope, but conformance remains partial and omitted phases stay missing", () => {
  const p = probe({ depth: "quick", complete: true });
  p.report.run.depth = "quick";
  p.report.run.phases.conformance = { status: "partial", reason: "quick depth omits slow conformance checks" };
  for (const phase of ["capability", "agentic", "fidelity"]) p.report.run.phases[phase] = { status: "not-run" };
  const row = onlyRow({ llmprobe: [p] });
  assert.equal(row.cells.probeConformance.value, 90);
  assert.equal(row.cells.probeConformance.partial, true);
  assert.match(row.cells.probeConformance.tip, /quick.*partial.*omits slow/);
  for (const key of ["probeCapability", "probeAgentic", "probeFidelity"]) assert.equal(row.cells[key].value, null, key);
});

// Just the DOM surface create() actually uses: named elements, event listeners,
// and a warnings <pre>. Rendering stays HTML strings; no DOM parser/framework.
function fakeDocument() {
  const elements = Object.fromEntries([
    "overviewTable", "overviewKpis", "overviewStatus", "overviewEmpty", "overviewWarnings", "overviewReload",
    "overviewDepth", "overviewConcurrency", "overviewAiderFormat", "overviewMinTools", "overviewExtra",
  ].map(id => [id, {
    innerHTML: "", textContent: "", hidden: false, checked: false, value: "", listeners: {},
    addEventListener(type, listener) { this.listeners[type] = listener; },
  }]));
  const pre = { textContent: "" };
  elements.overviewWarnings.querySelector = selector => {
    assert.equal(selector, "pre");
    return pre;
  };
  Object.assign(elements.overviewDepth, { value: "d0" });
  Object.assign(elements.overviewConcurrency, { value: "1" });
  Object.assign(elements.overviewAiderFormat, { value: "any" });
  Object.assign(elements.overviewMinTools, { value: "1" });
  return {
    elements, pre,
    document: { getElementById(id) { assert.ok(elements[id], `unexpected element: ${id}`); return elements[id]; } },
    change(id, value) {
      elements[id][id === "overviewExtra" ? "checked" : "value"] = value;
      elements[id].listeners.change();
    },
    sort(key) {
      const button = { dataset: { sort: key } };
      elements.overviewTable.listeners.click({ target: { closest(selector) {
        assert.equal(selector, "button[data-sort]");
        return button;
      } } });
    },
  };
}
function mount(options = {}) {
  const dom = fakeDocument();
  const api = create({
    document: dom.document, getBase: () => ({}), baseReady: Promise.resolve(),
    loadJson: async () => ({ runs: [] }), matches: () => true, dimmed: () => false,
    bitsFromName: () => null, ...options,
  });
  return { ...dom, api };
}
function renderedNames(view) {
  return [...view.elements.overviewTable.innerHTML.matchAll(/<td class=" rowkey"><span title="[^"]*">([^<]*)<\/span><\/td>/g)].map(m => m[1]);
}
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const tick = () => new Promise(resolve => setImmediate(resolve));
const URLS = {
  agent: "_agent-bench-scoreboards/manifest.json",
  toolEval: "_tool-eval-scoreboards/manifest.json",
  llmprobe: "_llmprobe-scoreboards/manifest.json",
};

test("create mounts usable base rows when every optional manifest fails, with diagnostics and no reloads", async () => {
  const requested = [];
  let changed = 0;
  const view = mount({
    getBase: () => ({ aider: [aider()], llama: [llama()] }),
    loadJson: async url => { requested.push(url); throw new Error("HTTP 404"); },
    onSourcesChanged: () => changed++,
  });
  assert.deepEqual(requested, [], "mount does not start network work before load");
  const loading = view.api.load();
  assert.deepEqual(renderedNames(view), [FOLDER], "base results render synchronously");
  assert.match(view.elements.overviewStatus.textContent, /loading sources/);
  await loading;
  assert.deepEqual(renderedNames(view), [FOLDER]);
  assert.deepEqual(requested.sort(), Object.values(URLS).sort());
  assert.equal(changed, 3);
  assert.equal(view.elements.overviewStatus.textContent, "1 / 1 models");
  assert.equal(view.elements.overviewEmpty.textContent, "");
  assert.equal(view.elements.overviewWarnings.hidden, false);
  for (const url of Object.values(URLS)) assert.ok(view.pre.textContent.includes(`${url}: HTTP 404`));
  await view.api.load();
  view.api.refresh();
  assert.equal(requested.length, 3, "load is idempotent and refresh does not refetch");
});

test("create tolerates rejected baseReady and malformed/failed optional manifests without hiding successful sources", async () => {
  const ready = deferred();
  const view = mount({
    baseReady: ready.promise,
    loadJson: async url => {
      if (url === URLS.agent) return { runs: [agent()] };
      if (url === URLS.toolEval) return { count: 0 };
      throw new Error("network unavailable");
    },
  });
  const loading = view.api.load();
  ready.reject(new Error("base data unavailable"));
  await loading;
  assert.deepEqual(renderedNames(view), [MODEL]);
  assert.deepEqual(view.api.gpus(), ["rtx5090"]);
  assert.match(view.pre.textContent, /base data unavailable/);
  assert.ok(view.pre.textContent.includes(`${URLS.toolEval}: missing runs array`));
  assert.ok(view.pre.textContent.includes(`${URLS.llmprobe}: network unavailable`));
  assert.doesNotMatch(view.elements.overviewStatus.textContent, /loading/);
});

test("create accumulates independently arriving sources and base data in either order", async () => {
  const snapshots = [];
  for (const order of [["agent", "toolEval", "llmprobe", "base"], ["base", "llmprobe", "toolEval", "agent"]]) {
    const jobs = Object.fromEntries(["base", "agent", "toolEval", "llmprobe"].map(key => [key, deferred()]));
    const requested = [];
    let base = {}, changed = 0;
    const view = mount({
      baseReady: jobs.base.promise, getBase: () => base,
      loadJson: url => {
        requested.push(url);
        return jobs[Object.keys(URLS).find(key => URLS[key] === url)].promise;
      },
      onSourcesChanged: () => changed++,
    });
    const loading = view.api.load();
    await view.api.load(); // A second call while loading must not start more requests.
    assert.equal(requested.length, 3);
    assert.equal(view.elements.overviewEmpty.textContent, "Loading benchmark results…");
    for (const key of order) {
      if (key === "base") {
        base = { aider: [aider()], llama: [llama()] };
        jobs.base.resolve();
      } else {
        const runs = {
          agent: [agent()], toolEval: [toolEval(), toolEval({ folder: "gfx1151-Tool-only", model: "gfx1151:Tool-only" })],
          llmprobe: [probe()],
        };
        jobs[key].resolve({ runs: runs[key] });
      }
      await tick();
      assert.ok(renderedNames(view).length > 0, `${key} results render before all jobs finish`);
    }
    await loading;
    assert.equal(changed, 3);
    assert.equal(view.elements.overviewWarnings.hidden, true);
    assert.equal(view.elements.overviewStatus.textContent, "2 / 2 models");
    snapshots.push({ html: view.elements.overviewTable.innerHTML, kpis: view.elements.overviewKpis.innerHTML, gpus: view.api.gpus() });
  }
  assert.deepEqual(snapshots[0], snapshots[1]);
});

test("create sorts missing scores last in both directions and treats 0 as data", async () => {
  const view = mount({ loadJson: async url => ({ runs: url === URLS.toolEval ? [
    toolEval({ folder: "Missing", report: {} }),
    toolEval({ folder: "Zero", report: { comparable_score: 0 } }),
    toolEval({ folder: "Positive", report: { comparable_score: 50 } }),
  ] : [] }) });
  await view.api.load();
  view.sort("comp");
  assert.deepEqual(renderedNames(view), ["Positive", "Zero", "Missing"]);
  assert.match(view.elements.overviewTable.innerHTML, /aria-sort="descending"/);
  assert.match(view.elements.overviewTable.innerHTML, />0%<\/a>/);
  view.sort("comp");
  assert.deepEqual(renderedNames(view), ["Zero", "Positive", "Missing"]);
  assert.match(view.elements.overviewTable.innerHTML, /aria-sort="ascending"/);
});

test("create applies global matches/highlights to enriched rows, and local minimum/extra controls", async () => {
  const folders = ["rtx5090-Model-Q4", "rtx5090-Model-Q8", "gfx1151-Model-Q4"];
  let gpu = null, minBits = 1, maxBits = 16, text = "";
  const seen = [];
  const view = mount({
    getBase: () => ({ aider: folders.map(folder => aider({ folder, model: folder, path: `${folder}/aider.computed.yaml` })) }),
    loadJson: async url => ({ runs: url === URLS.toolEval ? [toolEval({ folder: folders[0], model: folders[0] })] : [] }),
    bitsFromName: name => Number(name.match(/Q(\d+)/)?.[1]) || null,
    matches: row => {
      seen.push(row);
      return (!gpu || row.gpu === gpu) && row.bits >= minBits && row.bits <= maxBits && row.names.some(n => n.includes(text));
    },
    dimmed: row => row.bits !== 4,
  });
  await view.api.load();
  assert.equal(renderedNames(view).length, 3);
  gpu = "rtx5090";
  view.api.refresh();
  assert.deepEqual(renderedNames(view), folders.slice(0, 2));
  assert.equal(view.elements.overviewStatus.textContent, "2 / 3 models");
  assert.equal((view.elements.overviewTable.innerHTML.match(/<tr class="dim">/g) || []).length, 1);
  assert.match(view.elements.overviewKpis.innerHTML, /Models<\/div><div class="value">1<\/div>/, "KPIs exclude dimmed rows, while the table retains them");
  assert.ok(seen.some(row => row.bits === 8 && row.names.includes(folders[1])));
  assert.doesNotMatch(view.elements.overviewTable.innerHTML, /data-sort="toolLatency"/);
  view.change("overviewExtra", true);
  assert.match(view.elements.overviewTable.innerHTML, /data-sort="toolLatency"/);
  view.change("overviewMinTools", "2");
  assert.deepEqual(renderedNames(view), [folders[0]]);
  view.change("overviewMinTools", "1");
  minBits = maxBits = 4;
  view.api.refresh();
  assert.deepEqual(renderedNames(view), [folders[0]]);
  text = "does-not-exist";
  view.api.refresh();
  assert.deepEqual(renderedNames(view), []);
  assert.match(view.elements.overviewEmpty.textContent, /No models match/);
});

test("create settings changes rebuild selected throughput and Aider format", async () => {
  const view = mount({ getBase: () => ({
    aider: [aider()], llama: [llama(), llama({ depth: "d8192", concurrency: 2, "t/s": 7 })],
  }) });
  await view.api.load();
  assert.match(view.elements.overviewTable.innerHTML, /d0.*concurrency 1/);
  view.change("overviewDepth", "d8192");
  assert.doesNotMatch(view.elements.overviewTable.innerHTML, /tok\/s">7<\/a>/);
  view.change("overviewConcurrency", "2");
  assert.match(view.elements.overviewTable.innerHTML, /d8192.*concurrency 2/);
  assert.match(view.elements.overviewTable.innerHTML, /tok\/s">7<\/a>/);
  view.change("overviewAiderFormat", "diff");
  assert.doesNotMatch(view.elements.overviewTable.innerHTML, /Aider whole/);
  assert.deepEqual(renderedNames(view), [FOLDER], "llama data survives a nonmatching Aider format");
});

test("Aider timestamp parsing ignores uppercase T in an MTP alias", () => {
  const older = aider({ path: `${FOLDER}/aider.computed.yaml`, editFormat: "whole",
    rows: [{ test_cases: 10, pass_rate_2: 99, dirname: "2026-06-24-11-23-28--rtx5090-Model-MTP" }] });
  const newer = aider({ path: `${FOLDER}/aider-diff.computed.yaml`, editFormat: "diff",
    rows: [{ test_cases: 10, pass_rate_2: 10, dirname: "2026-06-25-11-23-28--rtx5090-Model-MTP" }] });
  for (const entries of [[older, newer], [newer, older]]) {
    const row = onlyRow({ aider: entries });
    assert.equal(row.cells.aider.value, 10);
    assert.equal(row.cells.aiderFormat.value, "diff");
  }
});

test("Agent histories use explicit folders instead of collapsing a reused endpoint model id", () => {
  const shared = "localhost:22545:localhost:22545";
  const rows = buildRows({ agent: [
    agent({ folder: "DeepSeek-IQ2", raw_key: shared, model: shared, source_path: `DeepSeek-IQ2/agent-bench/${RUN}/metrics.json` }),
    agent({ folder: "gfx1151-Hy3-Q2", raw_key: shared, model: shared, source_path: `gfx1151-Hy3-Q2/agent-bench/${RUN}/metrics.json` }),
  ] });
  assert.equal(rows.length, 2);
  assert.deepEqual(new Set(rows.map(r => r.key)), new Set(["DeepSeek-IQ2", "gfx1151-Hy3-Q2"]));
  assert.equal(rows[1].cells.agent.href, `gfx1151-Hy3-Q2/agent-bench/${RUN}/metrics.json`);
});

test("Malformed optional entries cannot poison healthy sources or later refreshes", async () => {
  const view = mount({ getBase: () => ({ aider: [aider()] }), loadJson: async url => ({
    runs: url === URLS.toolEval ? [null] : url === URLS.agent ? [agent()] : [],
  }) });
  await view.api.load();
  view.api.refresh();
  assert.deepEqual(renderedNames(view), [FOLDER]);
  assert.match(view.pre.textContent, /invalid run entry/);
  assert.match(view.elements.overviewTable.innerHTML, /Agent-bench/);
});

test("Successful detailed-tab reload or retry updates overview and clears old diagnostics", async () => {
  const view = mount({ loadJson: async () => { throw new Error("HTTP 404"); } });
  await view.api.load();
  view.api.updateManifest(URLS.toolEval, { runs: [toolEval({ folder: "new-result", report: { comparable_score: 84 } })] });
  assert.deepEqual(renderedNames(view), ["new-result"]);
  assert.match(view.elements.overviewTable.innerHTML, />84%<\/a>/);
  assert.ok(!view.pre.textContent.includes(URLS.toolEval));
  view.api.updateManifest(URLS.toolEval, { runs: [null] });
  view.api.refresh();
  assert.deepEqual(renderedNames(view), ["new-result"], "invalid replacement retains the last healthy data");
});

test("A skipped Agent-bench invocation does not replace the latest actual measurement", () => {
  const row = onlyRow({ agent: [agent({ ts: "2026-10-01T12:00:00Z" }),
    agent({ ts: "2026-10-02T12:00:00Z", schema: "empty", final_success_rate: null, json_valid_rate: null })] });
  assert.equal(row.cells.agent.value, 50);
  assert.equal(row.cells.agentJson.value, 100);
});

test("Overview reload explicitly refetches tool manifests", async () => {
  const calls = [];
  let score = 10;
  const view = mount({ loadJson: async (url, force) => {
    calls.push({ url, force });
    return { runs: url === URLS.toolEval ? [toolEval({ report: { comparable_score: score } })] : [] };
  } });
  await view.api.load();
  score = 20;
  await view.api.load(true);
  assert.equal(calls.length, 6);
  assert.ok(calls.slice(3).every(c => c.force));
  assert.match(view.elements.overviewTable.innerHTML, />20%<\/a>/);
  assert.equal(view.elements.overviewReload.disabled, false);
});
