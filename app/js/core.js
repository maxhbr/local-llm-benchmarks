// Dashboard core: tabs, data loading, global GPU/quant filters,
// llama-benchy tables and the cross-GPU factor matrix.
//
// Shared by every panel; must load first.

// List of *.computed.yaml files is loaded from datasets.json.
// Regenerate that file with: python3 ../scripts/extract-aider-stats.py . --all
let DATA_FILES = [];
const BASE_ERRORS = [];

const statusEl = document.getElementById("status");
const errorsEl = document.getElementById("errors");

// --- Tabs (collapsible groups) ---
// Only one group's tabs are visible at a time; the others are collapsed to
// just their header. Clicking a collapsed header opens that group and jumps
// to its first tab; clicking the header of the already-open group cycles to
// the next tab within that group (so e.g. a 2nd click on LLAMA-BENCHY reaches
// "llama-benchy graph", the 2nd tab).
function selectTab(id) {
  document.querySelectorAll(".tab").forEach(b =>
    b.classList.toggle("active", b.dataset.tab === id));
  document.querySelectorAll(".panel").forEach(p =>
    p.classList.toggle("active", p.id === `panel-${id}`));
  if (id === "overview" && window.ModelOverview) window.ModelOverview.load();
  renderBaseTab(id);
  if (id === "llamagrid" && window.Plotly) {
    const el = document.getElementById("chartGrid");
    if (el && el.data) Plotly.Plots.resize(el);
  }
  if ((id === "aidermatrix" || id === "aidererr") && window.AiderPerTest) {
    window.AiderPerTest.onTabActivated(id);
  }
  if (id.startsWith("teb-") && window.ToolEvalBench) {
    window.ToolEvalBench.onTabActivated(id);
  }
  if (id.startsWith("llmp-") && window.LlmProbe) window.LlmProbe.onTabActivated();
}

function setGroupOpen(group) {
  document.querySelectorAll(".tab-section").forEach(s => {
    const open = s.dataset.group === group;
    s.classList.toggle("collapsed", !open);
    s.querySelector(".tab-group").classList.toggle("open", open);
  });
}

function openGroup(group) {
  setGroupOpen(group);
  const first = document.querySelector(`.tab-section[data-group="${group}"] .tab`);
  if (first) selectTab(first.dataset.tab);
}

function cycleNextTab(group) {
  const tabs = [...document.querySelectorAll(`.tab-section[data-group="${group}"] .tab`)];
  const idx = tabs.findIndex(t => t.classList.contains("active"));
  const next = tabs[(idx + 1) % tabs.length];
  if (next) selectTab(next.dataset.tab);
}

document.querySelectorAll(".tab").forEach(btn =>
  btn.addEventListener("click", () => selectTab(btn.dataset.tab)));

document.querySelectorAll(".tab-section .tab-group").forEach(hdr => {
  hdr.addEventListener("click", () => {
    const section = hdr.closest(".tab-section");
    if (section.classList.contains("collapsed")) {
      openGroup(section.dataset.group);
    } else {
      cycleNextTab(section.dataset.group);
    }
  });
});

// Initial state: open whichever group holds the active tab, collapse the rest.
{
  const active = document.querySelector(".tab.active");
  const group = active ? active.closest(".tab-section").dataset.group : null;
  if (group) setGroupOpen(group);
}

// Escape a string for interpolation into HTML text or a quoted attribute.
// Escapes the five characters that can break out of either context; panels must
// use this rather than rolling their own (they had four subtly different copies).
function esc(value) {
  if (value === null || value === undefined) return "";
  return String(value).replace(/[&<>"']/g, c =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

// --- Deterministic color from string ---
function colorFor(name) {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
  const hue = h % 360;
  return `hsl(${hue} 70% 60%)`;
}

// Overview and detailed tabs share manifest requests, including in-flight
// loads. Evict failures so a later visit can retry a missing source.
const DASHBOARD_JSON = new Map();
const DASHBOARD_PENDING = new Set();
// Manifests that are too large for a plain repo blob (llmprobe) are stored
// gzip-compressed; DecompressionStream is the browser-side decoder.
function parseDashboardResponse(url, response) {
  if (!url.endsWith(".gz")) return response.json();
  if (typeof DecompressionStream !== "function" || !response.body) {
    return Promise.reject(new Error(`${url}: this browser cannot decompress gzip manifests`));
  }
  return new Response(response.body.pipeThrough(new DecompressionStream("gzip"))).json();
}
function loadDashboardJson(url, reload = false) {
  // Even forced reloads share an in-flight request. Otherwise the overview
  // and a detailed tab could apply old/new responses in the wrong order.
  if (DASHBOARD_JSON.has(url) && (!reload || DASHBOARD_PENDING.has(url))) return DASHBOARD_JSON.get(url);
  DASHBOARD_PENDING.add(url);
  const pending = fetch(url, { cache: "no-cache" }).then(response => {
    if (!response.ok) throw new Error(`${url}: ${response.status} ${response.statusText}`);
    return parseDashboardResponse(url, response);
  }).then(data => {
    if (window.ModelOverview) window.ModelOverview.updateManifest(url, data);
    return data;
  }).catch(error => {
    if (DASHBOARD_JSON.get(url) === pending) DASHBOARD_JSON.delete(url);
    throw error;
  }).finally(() => {
    DASHBOARD_PENDING.delete(url);
  });
  DASHBOARD_JSON.set(url, pending);
  return pending;
}

async function loadManifest() {
  const res = await fetch("datasets.json", { cache: "no-cache" });
  if (!res.ok) throw new Error(`datasets.json: ${res.status} ${res.statusText}`);
  const json = await res.json();
  if (!Array.isArray(json.files)) throw new Error("datasets.json: missing 'files' array");
  return json.files;
}

async function loadAll() {
  const results = [];
  const errs = [];
  await Promise.all(DATA_FILES.map(async (path) => {
    try {
      const res = await fetch(path);
      if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
      const text = await res.text();
      const rows = jsyaml.load(text);
      if (!Array.isArray(rows) || rows.length === 0) throw new Error("empty/invalid yaml");
      // sort by test_cases just in case
      rows.sort((a, b) => (a.test_cases ?? 0) - (b.test_cases ?? 0));
      const model = rows[0].model || "(unknown)";
      const editFormat = rows[0].edit_format || "";
      // folder is first path segment
      const folder = path.split("/")[0];
      const baseName = path.split("/").pop().replace(".computed.yaml", "");
      // Pretty short model label: strip openai/<host>: prefix
      const shortModel = String(model).replace(/^openai\//, "").replace(/^[^:]+:/, "");
      // Run timestamp: the last (final) snapshot carries the run's own date
      // and its dated directory name.
      const last = rows[rows.length - 1] || {};
      const when = last.dirname || last.date || "";
      results.push({
        path, folder, baseName, model, shortModel, editFormat, rows, when,
        date: String(when).slice(0, 10),
      });
    } catch (e) {
      errs.push(`${path}: ${e.message}`);
    }
  }));
  if (errs.length) {
    BASE_ERRORS.push(...errs);
    errorsEl.textContent = "Errors:\n" + errs.join("\n");
  }
  results.sort((a, b) => a.path.localeCompare(b.path));
  return results;
}

let DATASETS = [];
let LLAMA_ROWS = []; // parsed llama-benchy.csv rows
let chartPass = null;
let chartTokens = null;
let chartLlama = null;
let chartLlamaGraph = null;
let chartLlamaVs = null;
const DEPTHS = ["d0", "d8192", "d16384"];
const DEPTH_X = { d0: 0, d8192: 8192, d16384: 16384 };
const CONCURRENCIES = [1, 2, 4];
const DEPTH_STYLE = { d0: "circle", d8192: "triangle", d16384: "rect" };

// ====================================================================
// GLOBAL GRAPHICS-CARD FILTER
// The GPU is encoded differently per data source:
//   - llama-benchy model:   "rtx5090:Model"      (":"-prefix)
//   - aider model:          "openai/rtx5090:Model" (optional "openai/" then ":"-prefix)
//   - aider folder:         "rtx5090-Model"      ("-"-prefix, fallback)
//   - llmprobe / manifest runs: r.host === "rtx5090" (host field is the GPU)
// Anything without a recognizable known-GPU marker is grouped as "other".
// ====================================================================
const KNOWN_GPUS = ["rtx5090", "gfx1151"];
// Multi-select GPU filter: a Set of the GPU keys that are currently shown.
// All GPUs, including remote/unknown setups in "other", start checked so
// the overview starts with all models. An empty set hides everything.
let GPU_FILTER = new Set([...KNOWN_GPUS, "other"]);

// Detect GPU from a model-name string (handles "openai/" and ":" prefixes).
function gpuFromModel(model) {
  const s = String(model).replace(/^openai\//, "");
  const seg = s.split(":")[0];
  if (KNOWN_GPUS.includes(seg)) return seg;
  // some aider folders use a "-" separator
  const dash = s.split("-")[0];
  if (KNOWN_GPUS.includes(dash)) return dash;
  return "other";
}
// Detect GPU for an aider dataset (model field first, folder prefix fallback).
function gpuFromDataset(d) {
  const fromModel = gpuFromModel(d.model);
  if (fromModel !== "other") return fromModel;
  const folderSeg = String(d.folder || "").split("-")[0];
  return KNOWN_GPUS.includes(folderSeg) ? folderSeg : "other";
}
// Detect GPU for a manifest run: host is the GPU when it's a known one.
function gpuFromHost(host) {
  return KNOWN_GPUS.includes(host) ? host : "other";
}

const gpuMatchesRaw = (gpu) => GPU_FILTER.has(gpu);
const gpuMatches = (gpu) => gpuMatchesRaw(gpu);

// ====================================================================
// FILTER vs HIGHLIGHT — the header controls come in two independent
// groups with the same options:
//   Filter    — hides everything outside the selection, in every panel.
//   Highlight — among the entries that pass the filters, fades (greys
//               out) the ones outside the highlight selection.
// At its defaults (all cards checked, full bit range, empty pattern) the
// highlight selection covers everything, so nothing is faded.
// ====================================================================
// GPU highlight selection. null = untouched defaults: all highlighted.
let GPU_HI = null;

const hiGpuMatch = (gpu) => GPU_HI == null || GPU_HI.has(gpu);
// Highlight controls that do not depend on the run date.
const hiNonDateActive = () =>
  GPU_HI !== null || hiBitActive() || hiTextActive();
// Any highlight control narrowed away from its default?
const hiActive = () => hiNonDateActive() || hiDateActive();

// True when a displayed (filter-passing) entry falls outside the highlight
// selection — the renderers grey those out / fade them. `when` is the run's
// recorded date; pass undefined when the caller has no run to judge (the
// date control then does not apply), and "" for a run whose date is unknown
// (which cannot be shown to be inside the selection, so it fades — the same
// rule the date filter uses when it hides such rows).
function dimmed(gpu, bits, when, ...names) {
  if (hiNonDateActive()
      && !(hiGpuMatch(gpu) && hiBitsMatch(bits) && hiTextMatch(...names))) return true;
  return when !== undefined && hiDateActive() && !hiDateMatch(when);
}
const dimmedDataset = (d) =>
  dimmed(gpuFromDataset(d), bitsFromDataset(d), whenOfDataset(d),
    d.model, d.baseName, d.folder);
// No run behind a bare model name, so the date control does not apply.
const dimmedModel = (model) =>
  dimmed(gpuFromModel(model), bitsFromName(model), undefined, model);
// llama-benchy rows carry their own run date.
const dimmedLlamaRow = (r) =>
  dimmed(gpuFromModel(r.model), bitsFromName(r.model), whenOfLlamaRow(r), r.model);
// Group-level (per graphics card) fading, e.g. for frontier barriers.
const dimmedGpu = (gpu) => GPU_HI !== null && !GPU_HI.has(gpu);
// Faded for a reason OTHER than the graphics card. Per-GPU frontier
// barriers use this so a barrier is always computed over the same points
// as without a highlight — the whole barrier is then faded when its GPU is
// not highlighted, instead of changing shape.
const dimmedNonGpu = (bits, when, ...names) =>
  ((hiBitActive() || hiTextActive()) && !(hiBitsMatch(bits) && hiTextMatch(...names)))
  || (when !== undefined && hiDateActive() && !hiDateMatch(when));
const dimmedNonGpuDataset = (d) =>
  dimmedNonGpu(bitsFromDataset(d), whenOfDataset(d), d.model, d.baseName, d.folder);
const dimmedNonGpuModel = (model) =>
  dimmedNonGpu(bitsFromName(model), undefined, model);

// Grey used for everything faded by the highlight.
const DIM_COLOR = "rgba(140,148,160,0.35)";
const DIM_FILL  = "rgba(140,148,160,0.10)";
const dimC = (color, dim) => (dim ? DIM_COLOR : color);
// "  (n highlighted)" suffix for panel status lines (empty while the
// highlight selection is at its defaults).
const hlSuffix = (n) => (hiActive() ? `  (${n} highlighted)` : "");

// ====================================================================
// GLOBAL FREE-TEXT (WILDCARD) PATTERN MATCHING — shared by the Filter
// and Highlight header boxes. Same syntax in both:
// "Qwen*Q5" -> /qwen.*q5/  (unanchored, case-insensitive)
// Several patterns separated by spaces/commas match ANY of them;
// a pattern prefixed with "-" or "!" excludes matches.
// The FILTER set hides non-matching entries; the HIGHLIGHT set only
// fades them.
// ====================================================================
let TEXT_INCLUDE = []; // RegExp[] (filter)
let TEXT_EXCLUDE = []; // RegExp[] (filter)
let HI_TEXT_INCLUDE = []; // RegExp[] (highlight)
let HI_TEXT_EXCLUDE = []; // RegExp[] (highlight)

function wildcardToRegex(pattern) {
  const body = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&") // escape regex specials (keep * and ?)
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  try { return new RegExp(body, "i"); } catch { return null; }
}

// Parse a raw pattern string into a {include, exclude} RegExp-set pair.
function parseWildcards(raw) {
  const include = [], exclude = [];
  String(raw || "").split(/[\s,]+/).filter(Boolean).forEach(tok => {
    const neg = tok[0] === "-" || tok[0] === "!";
    const pat = neg ? tok.slice(1) : tok;
    if (!pat) return;
    const re = wildcardToRegex(pat);
    if (re) (neg ? exclude : include).push(re);
  });
  return { include, exclude };
}

function setTextFilter(raw) {
  ({ include: TEXT_INCLUDE, exclude: TEXT_EXCLUDE } = parseWildcards(raw));
}
function setHighlightText(raw) {
  ({ include: HI_TEXT_INCLUDE, exclude: HI_TEXT_EXCLUDE } = parseWildcards(raw));
}

const hiTextActive = () =>
  HI_TEXT_INCLUDE.length > 0 || HI_TEXT_EXCLUDE.length > 0;

// True when any of the given name candidates satisfies a pattern set.
function matchSet(include, exclude, names) {
  if (!include.length && !exclude.length) return true;
  const cands = names.map(n => String(n || "")).filter(Boolean);
  if (exclude.some(re => cands.some(c => re.test(c)))) return false;
  if (!include.length) return true;
  return include.some(re => cands.some(c => re.test(c)));
}

// True when any of the given name candidates satisfies the text filter.
function textMatchesRaw(...names) {
  return matchSet(TEXT_INCLUDE, TEXT_EXCLUDE, names);
}
// True when any of the given name candidates satisfies the highlight text.
function hiTextMatch(...names) {
  return matchSet(HI_TEXT_INCLUDE, HI_TEXT_EXCLUDE, names);
}
const textMatches = (...names) => textMatchesRaw(...names);

// ====================================================================
// GLOBAL "AFTER DATE" FILTER
// Every benchmark source records when its run happened, but in its own
// shape: aider's computed.yaml carries `date` (YYYY-MM-DD) and `dirname`
// (YYYY-MM-DD-HH-MM-SS--alias), llama-benchy.csv carries `date` and `run`
// (YYYYmmdd-HHMMSS), and the tool-eval / llmprobe manifests
// carry ISO `ts` next to a run directory name. One parser covers all of
// them so a single control can filter every panel that has a date.
// ====================================================================
let SINCE = null; // null = no lower bound; otherwise a yyyy-mm-dd string

// Parse the timestamp shapes above into epoch ms. Returns null when the
// value carries no recognizable date (e.g. a hand-written CSV row), which is
// different from "very old" — callers decide how to treat it.
// Timestamps are built as *local* times, the same basis as dayStart(), so a
// late-evening run cannot land after the following day's midnight.
function parseWhen(value) {
  if (!value) return null;
  const text = String(value).trim();
  // yyyy-mm-dd, optionally with a -HH-MM-SS, --suffix or T time attached.
  const ymd = text.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T-](\d{2})[-:](\d{2})[-:](\d{2}))?/);
  if (ymd) {
    const [, y, mo, d, h = "00", mi = "00", s = "00"] = ymd;
    return new Date(+y, +mo - 1, +d, +h, +mi, +s).getTime();
  }
  // yyyymmdd-HHMMSS (run directory names).
  const compact = text.match(/^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})/);
  if (compact) {
    const [, y, mo, d, h, mi, s] = compact;
    return new Date(+y, +mo - 1, +d, +h, +mi, +s).getTime();
  }
  return null;
}
// yyyy-mm-dd (local midnight, the granularity the control offers).
function dayStart(day) {
  const m = String(day || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  return new Date(+m[1], +m[2] - 1, +m[3]).getTime();
}
const dateFilterActive = () => SINCE !== null;

// True when any candidate shows a date at or after the selected day. An
// entry with no date cannot be shown to satisfy the bound, so it is hidden
// while the filter is active — same rule as an unknown quantization.
function dateMatchesRaw(...candidates) {
  if (SINCE === null) return true;
  const bound = dayStart(SINCE);
  if (bound === null) return true;
  const stamps = candidates.map(parseWhen).filter(t => t !== null);
  return stamps.some(t => t >= bound);
}
const dateMatches = (...candidates) => dateMatchesRaw(...candidates);

// The highlight half: entries inside this bound stay sharp, older ones fade
// instead of disappearing. Same day semantics as the filter.
let HI_SINCE = null;
const hiDateActive = () => HI_SINCE !== null;

function hiDateMatch(...candidates) {
  if (HI_SINCE === null) return true;
  const bound = dayStart(HI_SINCE);
  if (bound === null) return true;
  return candidates.map(parseWhen).filter(t => t !== null).some(t => t >= bound);
}

// The run timestamp of each source, as the filter candidates.
const whenOfDataset = (d) => d.when || (d.rows && (d.rows.at(-1)?.dirname || d.rows.at(-1)?.date));
const whenOfLlamaRow = (r) => r.date || r.run;

// ====================================================================
// GLOBAL QUANTIZATION (BITS-PER-WEIGHT) FILTER
// The bit size is deduced heuristically from the model name, e.g.
//   Q4_K_M / UD-Q5_K_XL / q4_0 / Q8_0  -> 4 / 5 / 4 / 8
//   IQ2_XS / IQ2XXS / UD-IQ1_M         -> 2 / 2 / 1
//   BF16 / F16 / FP8 / NVFP4 / MXFP4   -> 16 / 16 / 8 / 4 / 4
//   int4-AutoRound / INT8              -> 4 / 8
// When nothing matches the model's bit size is unknown (null); such
// entries are hidden as soon as the range is narrowed at all.
// ====================================================================
const BIT_MIN_LIMIT = 1, BIT_MAX_LIMIT = 16;
let BIT_MIN = BIT_MIN_LIMIT, BIT_MAX = BIT_MAX_LIMIT;

const BIT_PATTERNS = [
  /(?:^|[^a-z0-9])(?:ud[-_]?)?i?q(\d{1,2})(?![0-9])/i,   // Q4_K_M, IQ2_XS, IQ2XXS, q4_0
  /(?:^|[^a-z0-9])(?:nv|mx)?fp(\d{1,2})(?![0-9])/i,       // FP8, NVFP4, MXFP4
  /(?:^|[^a-z0-9])b?f(\d{1,2})(?![0-9])/i,                // BF16, F16, F32
  /(?:^|[^a-z0-9])u?int(\d{1,2})(?![0-9])/i,              // int4, uint8, INT8
  /(?:^|[^a-z0-9])(\d{1,2})bit(?![0-9])/i,                // 4bit, 8-bit
];

// Deduce bits-per-weight from a model / folder name. Returns null when unknown.
function bitsFromName(name) {
  const s = String(name || "").replace(/^openai\//, "").replace(/\.gguf\b/i, "");
  for (const re of BIT_PATTERNS) {
    const m = s.match(re);
    if (!m) continue;
    const n = Number(m[1]);
    if (Number.isFinite(n) && n >= 1 && n <= 32) return Math.min(n, BIT_MAX_LIMIT);
  }
  return null;
}

const bitFilterActive = () => BIT_MIN > BIT_MIN_LIMIT || BIT_MAX < BIT_MAX_LIMIT;
// Unknown bit size (null) passes only while the filter is at its full range.
function bitsMatchRaw(bits) {
  if (!bitFilterActive()) return true;
  if (bits == null) return false;
  return bits >= BIT_MIN && bits <= BIT_MAX;
}
const bitsMatch = (bits) => bitsMatchRaw(bits);
// Datasets carry both a model and a folder name — either may reveal the quant.
function bitsFromDataset(d) {
  return bitsFromName(d.model) ?? bitsFromName(d.baseName) ?? bitsFromName(d.folder);
}

// ====================================================================
// GLOBAL HIGHLIGHT QUANTIZATION (BITS-PER-WEIGHT) — second slider.
// Fades entries outside the range (among the ones the filters kept).
// Unknown bit sizes are faded once the highlight range is narrowed.
// ====================================================================
let HI_BIT_MIN = BIT_MIN_LIMIT, HI_BIT_MAX = BIT_MAX_LIMIT;
const hiBitActive = () => HI_BIT_MIN > BIT_MIN_LIMIT || HI_BIT_MAX < BIT_MAX_LIMIT;
function hiBitsMatch(bits) {
  if (!hiBitActive()) return true;
  if (bits == null) return false;
  return bits >= HI_BIT_MIN && bits <= HI_BIT_MAX;
}

// Filtered views of each data source, honoring the global GPU + quant filters.
function filteredDatasets() {
  return DATASETS.filter(d => gpuMatches(gpuFromDataset(d)) && bitsMatch(bitsFromDataset(d))
    && textMatches(d.model, d.baseName, d.folder)
    && dateMatches(whenOfDataset(d)));
}
function filteredLlamaRows() {
  return LLAMA_ROWS.filter(r =>
    gpuMatches(gpuFromModel(r.model)) && bitsMatch(bitsFromName(r.model))
    && textMatches(r.model)
    && dateMatches(whenOfLlamaRow(r)));
}

// Keep the two range thumbs ordered, update the label + selected track, re-render.
function applyBitFilter() {
  const { lo, hi } = orderedRange("bitMin", "bitMax");
  BIT_MIN = lo; BIT_MAX = hi;
  paintRange("bitVals", "bitSel", lo, hi);
  updateStatus();
  renderAll();
}
function applyHiBitFilter() {
  const { lo, hi } = orderedRange("hbitMin", "hbitMax");
  HI_BIT_MIN = lo; HI_BIT_MAX = hi;
  paintRange("hbitVals", "hbitSel", lo, hi);
  renderAll();
}
// Shared dual-slider plumbing — sort the two thumbs, return lo/hi.
function orderedRange(minId, maxId) {
  const minEl = document.getElementById(minId);
  const maxEl = document.getElementById(maxId);
  let lo = Number(minEl.value), hi = Number(maxEl.value);
  if (lo > hi) { const t = lo; lo = hi; hi = t; minEl.value = lo; maxEl.value = hi; }
  return { lo, hi };
}
// Paint the "a–b bit" label and the selected part of the slider track.
function paintRange(valsId, selId, lo, hi) {
  document.getElementById(valsId).textContent =
    lo === hi ? `${lo} bit` : `${lo}\u2013${hi} bit`;
  const span = BIT_MAX_LIMIT - BIT_MIN_LIMIT;
  const sel = document.getElementById(selId);
  sel.style.left  = `${((lo - BIT_MIN_LIMIT) / span) * 100}%`;
  sel.style.right = `${((BIT_MAX_LIMIT - hi) / span) * 100}%`;
}

function sortGpus(gpus) {
  return gpus.sort((a, b) => {
    const ai = KNOWN_GPUS.indexOf(a), bi = KNOWN_GPUS.indexOf(b);
    if (ai !== -1 || bi !== -1) return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi);
    return a.localeCompare(b);
  });
}

// Populate a header checkbox group from every data source we have loaded.
// populateGpuFilter builds the Filter group, populateGpuHighlight the
// Highlight one (same GPU list, all boxes pre-checked).
function gpuList() {
  const set = new Set(KNOWN_GPUS);
  set.add("other");
  DATASETS.forEach(d => set.add(gpuFromDataset(d)));
  LLAMA_ROWS.forEach(r => set.add(gpuFromModel(r.model)));
  if (window.ToolEvalBench && window.ToolEvalBench.gpus) {
    window.ToolEvalBench.gpus().forEach(g => set.add(g));
  }
  if (window.LlmProbe) window.LlmProbe.gpus().forEach(g => set.add(g));
  if (window.ModelOverview) window.ModelOverview.gpus().forEach(g => set.add(g));
  return sortGpus([...set]);
}

function buildGpuBoxes(boxId, checkedSet, onChange) {
  const box = document.getElementById(boxId);
  box.innerHTML = "";
  gpuList().forEach(g => {
    const label = document.createElement("label");
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.value = g;
    cb.checked = checkedSet ? checkedSet.has(g) : true;
    cb.addEventListener("change", onChange);
    label.appendChild(cb);
    label.appendChild(document.createTextNode(g));
    box.appendChild(label);
  });
}

function populateGpuFilter() {
  buildGpuBoxes("gpuFilter", GPU_FILTER, applyGpuFilter);
}
function populateGpuHighlight() {
  // GPU_HI == null means "defaults — everything highlighted": all checked.
  // Once the user changes a box we materialize the Set.
  buildGpuBoxes("gpuHi", GPU_HI, applyGpuHighlight);
}

// Build chart canvases only on their active tab, not while opening the overview.
function renderBaseTab(id) {
  if (id === "llamagrid") populateGridModels();
  const render = {
    pass: renderPass, passtable: renderPtable, tokens: renderTokens,
    seconds: renderSeconds, scatterpass: renderScatterPass, llama: renderLlama,
    llamagraph: renderLlamaGraph, llamavs: renderLlamaVs,
    llamafactor: renderLlamaFactor, llamagrid: renderGrid,
  }[id];
  if (render) render();
}

function renderAll() {
  renderBaseTab(document.querySelector(".tab.active")?.dataset.tab);
  if (window.ModelOverview) window.ModelOverview.refresh();
  if (window.AiderPerTest && window.AiderPerTest.refresh) window.AiderPerTest.refresh();
  if (window.ToolEvalBench && window.ToolEvalBench.refresh) window.ToolEvalBench.refresh();
  if (window.LlmProbe) window.LlmProbe.refresh();
}

// Header status line: the source counts, what is currently filtered away,
// and whether anything failed to load.
function updateStatus() {
  const active = [];
  if (dateFilterActive()) active.push(`since ${SINCE}`);
  statusEl.textContent = `${filteredDatasets().length}/${DATASETS.length} Aider datasets, `
    + `${filteredLlamaRows().length}/${LLAMA_ROWS.length} llama-benchy rows`
    + (active.length ? ` · filtered: ${active.join(", ")}` : "")
    + (BASE_ERRORS.length ? " · some data unavailable" : "");
}

// "After date" filter: the control holds a yyyy-mm-dd day; clearing it
// restores the unbounded view. The button is disabled at the default so it
// reads as "nothing to clear".
function applyDateFilter() {
  const input = document.getElementById("dateFilter");
  SINCE = input.value && dayStart(input.value) !== null ? input.value : null;
  input.classList.toggle("set", SINCE !== null);
  document.getElementById("dateFilterClear").disabled = SINCE === null;
  updateStatus();
  renderAll();
}

// The highlight half of the same control: sets the fade bound only.
function applyHiDateFilter() {
  const input = document.getElementById("hdateFilter");
  HI_SINCE = input.value && dayStart(input.value) !== null ? input.value : null;
  input.classList.toggle("set", HI_SINCE !== null);
  document.getElementById("hdateFilterClear").disabled = HI_SINCE === null;
  renderAll();
}

(function () {
  const input = document.getElementById("dateFilter");
  const clear = document.getElementById("dateFilterClear");
  input.addEventListener("change", applyDateFilter);
  clear.addEventListener("click", () => { input.value = ""; applyDateFilter(); });
  clear.disabled = true;

  const hiInput = document.getElementById("hdateFilter");
  const hiClear = document.getElementById("hdateFilterClear");
  hiInput.addEventListener("change", applyHiDateFilter);
  hiClear.addEventListener("click", () => { hiInput.value = ""; applyHiDateFilter(); });
  hiClear.disabled = true;
})();

function applyGpuFilter() {
  const boxes = document.querySelectorAll("#gpuFilter input[type=checkbox]");
  GPU_FILTER = new Set([...boxes].filter(cb => cb.checked).map(cb => cb.value));
  updateStatus();
  renderAll();
}

function applyGpuHighlight() {
  const boxes = document.querySelectorAll("#gpuHi input[type=checkbox]");
  const set = new Set([...boxes].filter(cb => cb.checked).map(cb => cb.value));
  // all checked = the untouched default selection — collapse back so the
  // status lines drop the "(n highlighted)" suffix again
  GPU_HI = set.size === boxes.length ? null : set;
  renderAll();
}

function populateGridModels() {
  const sel = document.getElementById("gridModel");
  const prev = sel.value;
  const models = [...new Set(filteredLlamaRows().map(r => r.model))].sort();
  sel.innerHTML = "";
  models.forEach((m, i) => {
    const opt = document.createElement("option");
    opt.value = m;
    // models outside the highlight selection are flagged in the list
    opt.textContent = dimmedModel(m) ? `${m}  (outside highlight)` : m;
    sel.appendChild(opt);
  });
  // keep prior model if still present, otherwise select the first
  if (prev && models.includes(prev)) sel.value = prev;
  else if (models.length) sel.selectedIndex = 0;
}

function renderGrid() {
  const test = document.getElementById("gridTest").value;
  const scale = document.getElementById("gridScale").value;
  const model = document.getElementById("gridModel").value;
  const statusEl3 = document.getElementById("gridStatus");
  const target = document.getElementById("chartGrid");

  if (!model) { Plotly.purge(target); statusEl3.textContent = ""; return; }

  // z[i][j] = t/s at concurrency CONCURRENCIES[i], depth DEPTHS[j].
  const z = CONCURRENCIES.map(c => DEPTHS.map(d => {
    const row = LLAMA_ROWS.find(r =>
      r.model === model && r.test === test
      && r.depth === d && r.concurrency === c
      && dateMatches(whenOfLlamaRow(r)));
    return row && typeof row["t/s"] === "number" ? row["t/s"] : null;
  }));

  const present = z.flat().filter(v => v != null).length;
  statusEl3.textContent = `${present}/9 points present`;

  const xLabels = DEPTHS;                  // categorical tick labels
  const xVals = DEPTHS.map(d => DEPTH_X[d]);
  const yLabels = CONCURRENCIES.map(String);
  const yVals = CONCURRENCIES;

  // Scatter markers for the 9 actual measurements
  const sx = [], sy = [], sz = [], stext = [];
  CONCURRENCIES.forEach((c, i) => DEPTHS.forEach((d, j) => {
    const v = z[i][j];
    if (v == null) return;
    sx.push(DEPTH_X[d]);
    sy.push(c);
    sz.push(v);
    stext.push(`depth=${d}<br>conc=${c}<br>t/s=${v.toFixed(2)}`);
  }));

  const surface = {
    type: "surface",
    x: xVals,
    y: yVals,
    z,
    colorscale: "Viridis",
    showscale: true,
    opacity: 0.85,
    contours: {
      z: { show: true, usecolormap: true, project: { z: true } },
    },
    hoverinfo: "skip",
  };

  const markers = {
    type: "scatter3d",
    mode: "markers",
    x: sx, y: sy, z: sz,
    marker: { size: 5, color: "#ffffff", line: { color: "#000", width: 1 } },
    text: stext,
    hovertemplate: "%{text}<extra></extra>",
    name: "measured",
  };

  const layout = {
    paper_bgcolor: "#161a22",
    plot_bgcolor: "#161a22",
    font: { color: "#e6e6e6" },
    margin: { l: 0, r: 0, t: 30, b: 0 },
    title: { text: `${model}  —  ${test} t/s`, font: { size: 14 } },
    scene: {
      xaxis: {
        title: "depth",
        tickvals: xVals, ticktext: xLabels,
        gridcolor: "#262b36", zerolinecolor: "#262b36",
      },
      yaxis: {
        title: "concurrency",
        tickvals: yVals, ticktext: yLabels,
        gridcolor: "#262b36", zerolinecolor: "#262b36",
      },
      zaxis: {
        title: `${test} t/s`,
        type: scale,
        gridcolor: "#262b36", zerolinecolor: "#262b36",
      },
      camera: { eye: { x: 1.6, y: -1.6, z: 1.0 } },
    },
    showlegend: false,
  };

  Plotly.react(target, [surface, markers], layout,
               { responsive: true, displaylogo: false });
}

// Minimal CSV parser (no quoted-comma support — none needed in llama-benchy.csv).
function parseCSV(text) {
  const lines = text.split(/\r?\n/).filter(l => l.length > 0);
  if (lines.length === 0) return { header: [], rows: [] };
  const header = lines[0].split(",");
  const rows = lines.slice(1).map(line => {
    const cells = line.split(",");
    const obj = {};
    header.forEach((h, i) => {
      const raw = cells[i] ?? "";
      if (raw === "") {
        obj[h] = null;
      } else {
        const n = Number(raw);
        obj[h] = Number.isFinite(n) && raw.trim() !== "" ? n : raw;
      }
    });
    return obj;
  });
  return { header, rows };
}

async function loadLlama() {
  try {
    const res = await fetch("llama-benchy.csv", { cache: "no-cache" });
    if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
    const text = await res.text();
    const { rows } = parseCSV(text);
    LLAMA_ROWS = rows;
  } catch (e) {
    LLAMA_ROWS = [];
    const cur = errorsEl.textContent;
    const message = `llama-benchy.csv: ${e.message}`;
    BASE_ERRORS.push(message);
    errorsEl.textContent = (cur ? cur + "\n" : "") + message;
  }
}

function tasksOf(d) {
  const last = d.rows[d.rows.length - 1] || {};
  return typeof last.test_cases === "number" ? last.test_cases : d.rows.length;
}

// Harness-health info for one benchmark dataset (its rows are the
// cumulative snapshots of one run; the LAST row carries the final counts).
// Returns null for healthy runs or older computed.yaml without the fields.
// `poisoned` counts tests whose FAIL was caused by a broken benchmark
// container — e.g. the 2026-12-09 runs where every javascript exercise died
// with "sh: 1: jest: not found" and every rust one with a broken toolchain:
// the model could never pass those, so the run's pass rates are invalid.
function harnessInfoOf(d) {
  const last = d.rows[d.rows.length - 1];
  if (!last) return null;
  const n = Number(last.harness_poisoned_tests);
  if (!Number.isFinite(n) || n <= 0) return null;
  return { poisoned: n };
}
function harnessLabel(d) {
  const h = harnessInfoOf(d);
  return h ? ` ⚠harness(${h.poisoned})` : "";
}

function buildPassDatasets(metric, minTasks) {
  return filteredDatasets()
    .filter(d => tasksOf(d) >= minTasks)
    .map(d => {
      const tasks = tasksOf(d);
      const base = `${d.folder} / ${d.baseName}`;
      const label = `${base}  [${tasks}]${harnessLabel(d)}`;
      const color = dimC(colorFor(base), dimmedDataset(d));
      return {
        label,
        data: d.rows.map(r => ({ x: r.test_cases, y: r[metric] })),
        borderColor: color,
        backgroundColor: color,
        tension: 0.2,
        pointRadius: 0,
        pointHoverRadius: 4,
        borderWidth: 2,
      };
    });
}

// Build a pair of datasets per benchmark: lower (pass_rate_1) then upper (pass_rate_2)
// with fill: '-1' so Chart.js fills the band between them.
function buildBandDatasets(showLines, minTasks) {
  const datasets = [];
  filteredDatasets().filter(d => tasksOf(d) >= minTasks).forEach(d => {
    const tasks = tasksOf(d);
    const base = `${d.folder} / ${d.baseName}`;
    const label = `${base}  [${tasks}]${harnessLabel(d)}`;
    const dim = dimmedDataset(d);
    const stroke = dimC(colorFor(base), dim);
    // translucent fill: hsl -> hsla
    const fill = dim ? DIM_FILL
      : stroke.replace("hsl(", "hsla(").replace(")", " / 0.25)");
    // lower bound (pass_rate_1) — invisible line, just a reference for the fill above
    datasets.push({
      label: `${label} (lower)`,
      data: d.rows.map(r => ({ x: r.test_cases, y: r.pass_rate_1 })),
      borderColor: showLines ? stroke : "rgba(0,0,0,0)",
      backgroundColor: "rgba(0,0,0,0)",
      borderWidth: showLines ? 1 : 0,
      borderDash: showLines ? [4, 4] : undefined,
      pointRadius: 0,
      pointHoverRadius: showLines ? 3 : 0,
      tension: 0.2,
      fill: false,
      // hide from legend (we'll show one entry per benchmark via the upper dataset)
      _hideFromLegend: true,
    });
    // upper bound (pass_rate_2) — fills down to previous dataset
    datasets.push({
      label,
      data: d.rows.map(r => ({ x: r.test_cases, y: r.pass_rate_2 })),
      borderColor: stroke,
      backgroundColor: fill,
      borderWidth: 2,
      pointRadius: 0,
      pointHoverRadius: 4,
      tension: 0.2,
      fill: "-1",
    });
  });
  return datasets;
}

// Theoretical best pass_rate_2: precomputed per-test in
// extract-aider-stats.py and stored as the ``theoretical_pass_rate_2`` field
// of each *.computed.yaml snapshot. It counts a non-passing test as a pass
// only when that test never got a fair shot — it carried an execution-error
// signal (error_outputs / malformed / syntax_errors / test_timeouts /
// exhausted_context_windows) or produced no outcomes at all — so genuine
// coding failures are NOT recovered. Falls back to pass_rate_2 (a flat
// band) when the field is absent (e.g. an older run.log with no results:
// blocks).
function theoreticalPassRate2(row) {
  const raw = row.theoretical_pass_rate_2;
  if (raw == null) return Number(row.pass_rate_2) || 0;
  const t = Number(raw);
  return Number.isFinite(t) ? t : (Number(row.pass_rate_2) || 0);
}

// Band view: pass_rate_2 as the solid line, with a translucent area above it
// up to theoretical_pass_rate_2_without_errors (the ceiling). The solid line
// owns the fill (fill: "+1" toward the next dataset) so toggling it via the
// legend hides the line and its band together; the ceiling dataset is hidden
// from the legend and just provides the upper bound (drawn as a dashed line).
function buildTheoreticalBandDatasets(minTasks) {
  const datasets = [];
  filteredDatasets().filter(d => tasksOf(d) >= minTasks).forEach(d => {
    const tasks = tasksOf(d);
    const base = `${d.folder} / ${d.baseName}`;
    const label = `${base}  [${tasks}]${harnessLabel(d)}`;
    const dim = dimmedDataset(d);
    const stroke = dimC(colorFor(base), dim);
    // translucent fill: hsl -> hsla
    const fill = dim ? DIM_FILL
      : stroke.replace("hsl(", "hsla(").replace(")", " / 0.25)");
    // lower bound = pass_rate_2: the solid actual line; fills UP to the ceiling
    datasets.push({
      label,
      data: d.rows.map(r => ({ x: r.test_cases, y: r.pass_rate_2 })),
      borderColor: stroke,
      backgroundColor: fill,
      borderWidth: 2,
      pointRadius: 0,
      pointHoverRadius: 4,
      tension: 0.2,
      fill: "+1",
    });
    // upper bound = theoretical_pass_rate_2_without_errors: the ceiling line
    datasets.push({
      label: `${label} (theoretical)`,
      data: d.rows.map(r => ({ x: r.test_cases, y: theoreticalPassRate2(r) })),
      borderColor: stroke,
      backgroundColor: "rgba(0,0,0,0)",
      borderWidth: 1,
      borderDash: [4, 4],
      pointRadius: 0,
      pointHoverRadius: 0,
      tension: 0.2,
      fill: false,
      _hideFromLegend: true,
    });
  });
  return datasets;
}

function buildTokenDatasets(metric, perSecond = false) {
  return filteredDatasets().map(d => {
    const label = `${d.shortModel}${d.editFormat ? ` (${d.editFormat})` : ""}`;
    const color = dimC(colorFor(label + d.path), dimmedDataset(d));
    const baseFn = metric === "total_tokens"
      ? (r => (r.prompt_tokens || 0) + (r.completion_tokens || 0))
      : (r => r[metric]);
    const yFn = perSecond
      ? (r => {
          const v = baseFn(r);
          return typeof r.seconds_per_case === "number" && r.seconds_per_case > 0
            ? v / r.seconds_per_case : null;
        })
      : baseFn;
    return {
      label,
      data: d.rows.map(r => ({ x: r.test_cases, y: yFn(r) })),
      borderColor: color,
      backgroundColor: color,
      tension: 0.2,
      pointRadius: 0,
      pointHoverRadius: 4,
      borderWidth: 2,
    };
  });
}

function commonOpts(yTitle, yIsPercent = false, yScaleType = "linear") {
  return {
    responsive: true,
    maintainAspectRatio: false,
    interaction: { mode: "nearest", intersect: false },
    plugins: {
      legend: {
        position: "bottom",
        labels: {
          color: "#e6e6e6",
          boxWidth: 12,
          filter: (item, data) => {
            const ds = data.datasets[item.datasetIndex];
            return !(ds && ds._hideFromLegend);
          },
        },
      },
      tooltip: {
        callbacks: {
          title: items => items.length ? `test_cases = ${items[0].parsed.x}` : "",
        },
      },
    },
    scales: {
      x: {
        type: "linear",
        title: { display: true, text: "test_cases", color: "#9aa3b2" },
        ticks: { color: "#9aa3b2" },
        grid: { color: "#262b36" },
      },
      y: {
        type: yScaleType,
        title: { display: true, text: yTitle, color: "#9aa3b2" },
        ticks: {
          color: "#9aa3b2",
          callback: v => yIsPercent ? `${v}%` : v,
        },
        grid: { color: "#262b36" },
        ...(yIsPercent ? { min: 0, max: 100 } : {}),
      },
    },
  };
}

function renderPass() {
  const view = document.getElementById("passView").value;
  const metric = document.getElementById("passMetric").value;
  const minTasks = Math.max(0, Number(document.getElementById("passMinTasks").value) || 0);
  const metricSel = document.getElementById("passMetric");
  // The metric selector only matters for the "lines" view.
  metricSel.disabled = view === "area" || view === "theoretical";

  let datasets, visibleRuns, title;
  if (view === "area") {
    datasets = buildBandDatasets(false, minTasks);
    visibleRuns = datasets.length / 2;
    title = "pass rate (%)  —  band = pass_rate_1 → pass_rate_2";
  } else if (view === "theoretical") {
    datasets = buildTheoreticalBandDatasets(minTasks);
    visibleRuns = datasets.length / 2;
    title = "pass_rate_2 (%)  —  band up to theoretical best (infra errors counted as passes)";
  } else {
    datasets = buildPassDatasets(metric, minTasks);
    visibleRuns = datasets.length;
    title = `${metric} (%)`;
  }
  const hidden = filteredDatasets().length - visibleRuns;
  document.getElementById("passStatus").textContent =
    `${visibleRuns} runs` + (hidden ? `  (${hidden} hidden by min tasks)` : "")
    + hlSuffix(filteredDatasets()
        .filter(d => tasksOf(d) >= minTasks && !dimmedDataset(d)).length);
  if (chartPass) chartPass.destroy();
  chartPass = new Chart(document.getElementById("chartPass"), {
    type: "line",
    data: { datasets },
    options: commonOpts(title, true),
  });
}

// Simple Chart.js plugin to draw vertical error bars on bar charts.
// Reads dataset.errors[i] (same length as data) and draws a whisker around each bar's top.
const errorBarPlugin = {
  id: "errorBars",
  afterDatasetsDraw(chart) {
    const { ctx, scales } = chart;
    const yScale = scales.y;
    chart.data.datasets.forEach((ds, dsIdx) => {
      if (!ds.errors) return;
      const meta = chart.getDatasetMeta(dsIdx);
      ctx.save();
      ctx.strokeStyle = "rgba(230,230,230,0.7)";
      ctx.lineWidth = 1;
      meta.data.forEach((bar, i) => {
        const err = ds.errors[i];
        const val = ds.data[i];
        if (err == null || val == null) return;
        const x = bar.x;
        const yTop = yScale.getPixelForValue(val + err);
        const yBot = yScale.getPixelForValue(Math.max(0, val - err));
        ctx.beginPath();
        ctx.moveTo(x, yTop); ctx.lineTo(x, yBot);
        ctx.moveTo(x - 4, yTop); ctx.lineTo(x + 4, yTop);
        ctx.moveTo(x - 4, yBot); ctx.lineTo(x + 4, yBot);
        ctx.stroke();
      });
      ctx.restore();
    });
  },
};

function renderLlama() {
  const test = document.getElementById("llamaTest").value;
  const depth = document.getElementById("llamaDepth").value;
  const conc = Number(document.getElementById("llamaConc").value);
  const metric = document.getElementById("llamaMetric").value;
  const sort = document.getElementById("llamaSort").value;
  const statusEl2 = document.getElementById("llamaStatus");

  let filtered = filteredLlamaRows().filter(r =>
    r.test === test && r.depth === depth && r.concurrency === conc
                      && typeof r[metric] === "number");

  const errKey = `${metric}_err`;
  const items = filtered.map(r => ({
    model: r.model,
    value: r[metric],
    err: typeof r[errKey] === "number" ? r[errKey] : 0,
    dim: dimmedLlamaRow(r),
  }));

  if (sort === "value-desc") items.sort((a, b) => b.value - a.value);
  else if (sort === "value-asc") items.sort((a, b) => a.value - b.value);
  else items.sort((a, b) => a.model.localeCompare(b.model));

  statusEl2.textContent = `${items.length} models`
    + hlSuffix(items.filter(i => !i.dim).length);

  const labels = items.map(i => i.model);
  const data = items.map(i => i.value);
  const errors = items.map(i => i.err);
  const colors = items.map(i => dimC(colorFor(i.model), i.dim));

  if (chartLlama) chartLlama.destroy();
  chartLlama = new Chart(document.getElementById("chartLlama"), {
    type: "bar",
    data: {
      labels,
      datasets: [{
        label: `${metric}  (test=${test}, depth=${depth}, conc=${conc})`,
        data,
        errors,
        backgroundColor: colors,
        borderColor: colors,
        borderWidth: 1,
      }],
    },
    plugins: [errorBarPlugin],
    options: {
      indexAxis: "y",
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: { display: false },
        tooltip: {
          callbacks: {
            label: ctx => {
              const e = ctx.dataset.errors?.[ctx.dataIndex];
              const v = ctx.parsed.x;
              return e != null
                ? `${metric}: ${v.toFixed(2)} ± ${e.toFixed(2)}`
                : `${metric}: ${v.toFixed(2)}`;
            },
          },
        },
      },
      scales: {
        x: {
          title: { display: true, text: metric, color: "#9aa3b2" },
          ticks: { color: "#9aa3b2" },
          grid: { color: "#262b36" },
          beginAtZero: true,
        },
        y: {
          ticks: { color: "#e6e6e6", autoSkip: false, font: { size: 11 } },
          grid: { color: "#262b36" },
        },
      },
    },
  });
}

// Line chart: depth (x) vs metric (y), one line per model. Test + concurrency are fixed.
function renderLlamaGraph() {
  const test = document.getElementById("lgraphTest").value;
  const conc = Number(document.getElementById("lgraphConc").value);
  const metric = document.getElementById("lgraphMetric").value;
  const scale = document.getElementById("lgraphScale").value;
  const statusEl4 = document.getElementById("lgraphStatus");

  const rows = filteredLlamaRows().filter(r =>
    r.test === test && r.concurrency === conc && typeof r[metric] === "number");

  // group rows by model, then place each on the depth axis
  const byModel = new Map();
  const dimmedRows = new Map(); // model -> every row outside the highlight
  for (const r of rows) {
    if (!byModel.has(r.model)) byModel.set(r.model, {});
    byModel.get(r.model)[r.depth] = r[metric];
    dimmedRows.set(r.model, (dimmedRows.get(r.model) !== false) && dimmedLlamaRow(r));
  }

  const models = [...byModel.keys()].sort();
  // A series is faded when none of its depths is inside the highlight.
  const dimOf = (model) => dimmedRows.get(model) !== false;
  const datasets = models.map(model => {
    const vals = byModel.get(model);
    const color = dimC(colorFor(model), dimOf(model));
    return {
      label: model,
      data: DEPTHS.map(d => ({ x: DEPTH_X[d], y: d in vals ? vals[d] : null })),
      borderColor: color,
      backgroundColor: color,
      tension: 0.2,
      pointRadius: 3,
      pointHoverRadius: 5,
      borderWidth: 2,
      spanGaps: true,
    };
  });

  statusEl4.textContent = `${models.length} models`
    + hlSuffix(models.filter(m => !dimOf(m)).length);

  if (chartLlamaGraph) chartLlamaGraph.destroy();
  chartLlamaGraph = new Chart(document.getElementById("chartLlamaGraph"), {
    type: "line",
    data: { datasets },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      interaction: { mode: "nearest", intersect: false },
      plugins: {
        legend: { position: "bottom", labels: { color: "#e6e6e6", boxWidth: 12 } },
        tooltip: {
          callbacks: {
            title: items => items.length ? `depth = ${items[0].parsed.x}` : "",
            label: ctx => `${ctx.dataset.label}: ${ctx.parsed.y.toFixed(2)}`,
          },
        },
      },
      scales: {
        x: {
          type: "linear",
          title: { display: true, text: "depth", color: "#9aa3b2" },
          min: Math.min(...DEPTHS.map(d => DEPTH_X[d])),
          max: Math.max(...DEPTHS.map(d => DEPTH_X[d])),
          afterBuildTicks: axis => {
            axis.ticks = DEPTHS.map(d => ({ value: DEPTH_X[d] }));
          },
          ticks: {
            color: "#9aa3b2",
            callback: v => {
              const d = DEPTHS.find(k => DEPTH_X[k] === v);
              return d ?? v;
            },
          },
          grid: { color: "#262b36" },
        },
        y: {
          type: scale,
          title: { display: true, text: metric, color: "#9aa3b2" },
          ticks: { color: "#9aa3b2" },
          grid: { color: "#262b36" },
          beginAtZero: scale === "linear",
        },
      },
    },
  });
}

// Frontier barrier per GPU for the pp2048-vs-tg128 scatter. Both axes are
// throughput (more is better) for t/s metrics and latency (less is better)
// for the ms metrics, so "better" flips with the metric. A point is on its
// GPU's frontier when no other same-GPU point is better-or-equal on both
// axes and strictly better on one. Only the d0 point of each model counts.
function buildLlamaVsFrontierDatasets(d0Points, metric) {
  const lower = LF_LATENCY_METRICS.has(metric);
  const ge = (a, b) => (lower ? a <= b : a >= b); // a at least as good as b
  const gt = (a, b) => (lower ? a <  b : a >  b); // a strictly better than b
  const byGpu = new Map();
  d0Points.forEach(p => {
    if (!byGpu.has(p.gpu)) byGpu.set(p.gpu, []);
    byGpu.get(p.gpu).push(p);
  });
  return [...byGpu.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([gpu, all]) => {
      const pts = all.filter(p => !dimmedNonGpu(bitsFromName(p.model), p.when, p.model));
      const frontier = pts.filter(p => !pts.some(q =>
        ge(q.x, p.x) && ge(q.y, p.y) && (gt(q.x, p.x) || gt(q.y, p.y))));
      frontier.sort((a, b) => a.x - b.x || a.y - b.y);
      const color = dimC(GPU_FRONTIER_COLORS[gpu] || colorFor(`frontier:${gpu}`),
                         dimmedGpu(gpu));
      return {
        label: `frontier: ${gpu}`,
        data: frontier.map(p => ({ x: p.x, y: p.y, depth: "d0", model: p.model })),
        borderColor: color,
        backgroundColor: color,
        showLine: true,
        tension: 0,
        borderDash: [6, 4],
        borderWidth: 2,
        pointRadius: 2.5,
        pointHoverRadius: 5,
        fill: false,
      };
    });
}

// Scatter: pp2048 (x) vs tg128 (y) — one line per model, one point per depth.
function renderLlamaVs() {
  const conc   = Number(document.getElementById("lvsConc").value);
  const metric = document.getElementById("lvsMetric").value;
  const depthSel = document.getElementById("lvsDepth").value; // "lines" | depth
  const xScale = document.getElementById("lvsXScale").value;
  const yScale = document.getElementById("lvsYScale").value;
  const statusEl5 = document.getElementById("lvsStatus");

  const rows = filteredLlamaRows().filter(r =>
    r.concurrency === conc && typeof r[metric] === "number");

  // group by model, then depth: { [depth]: { pp2048: value, tg128: value } }
  const byModel = new Map();
  const dimmedRows = new Map(); // model -> every row outside the highlight
  const whenByModel = new Map(); // model -> newest run date
  for (const r of rows) {
    if (r.test !== "pp2048" && r.test !== "tg128") continue;
    if (!DEPTHS.includes(r.depth)) continue;
    if (!byModel.has(r.model)) byModel.set(r.model, {});
    const perDepth = byModel.get(r.model);
    if (!perDepth[r.depth]) perDepth[r.depth] = {};
    perDepth[r.depth][r.test] = r[metric];
    dimmedRows.set(r.model, (dimmedRows.get(r.model) !== false) && dimmedLlamaRow(r));
    const when = whenOfLlamaRow(r);
    if (!whenByModel.has(r.model)
        || (parseWhen(when) ?? -Infinity) > (parseWhen(whenByModel.get(r.model)) ?? -Infinity)) {
      whenByModel.set(r.model, when);
    }
  }
  const dimOf = (model) => dimmedRows.get(model) !== false;

  const models = [...byModel.keys()].sort();
  const shownDepths = depthSel === "lines" ? DEPTHS : [depthSel];
  let points = 0;
  const datasets = [];
  // d0 points of every model (independent of the depth selection) — the
  // frontier barriers are always computed over the base depth.
  const d0Points = [];
  models.forEach(model => {
    const v = byModel.get(model).d0 || {};
    if (typeof v.pp2048 === "number" && typeof v.tg128 === "number") {
      d0Points.push({ x: v.pp2048, y: v.tg128, gpu: gpuFromModel(model), model,
        when: whenByModel.get(model) });
    }
  });
  models.forEach(model => {
    const perDepth = byModel.get(model);
    // Points in depth order (d0 → d16384) so the connecting line follows depth.
    const data = shownDepths
      .map(d => ({ d, v: perDepth[d] || {} }))
      .filter(({ v }) => typeof v.pp2048 === "number" && typeof v.tg128 === "number")
      .map(({ d, v }) => ({ x: v.pp2048, y: v.tg128, depth: d }));
    if (!data.length) return;
    points += data.length;
    const color = dimC(colorFor(model), dimOf(model));
    datasets.push({
      label: model,
      data,
      borderColor: color,
      backgroundColor: color,
      pointRadius: 6,
      pointHoverRadius: 9,
      // distinct marker per depth: d0 = circle, d8192 = triangle, d16384 = square
      pointStyle: data.map(p => DEPTH_STYLE[p.depth] || "circle"),
      showLine: depthSel === "lines",
      borderWidth: 2,
      tension: 0,
    });
  });

  const missing = models.length - datasets.length;
  const frontierDatasets = buildLlamaVsFrontierDatasets(d0Points, metric);
  statusEl5.textContent = `${datasets.length} models, ${points} points`
    + (depthSel === "lines" ? "" : `  (${depthSel} only)`)
    + (missing ? `  (${missing} missing pp2048 or tg128)` : "")
    + hlSuffix(datasets.filter(ds => !dimOf(ds.label)).length);

  if (chartLlamaVs) chartLlamaVs.destroy();
  chartLlamaVs = new Chart(document.getElementById("chartLlamaVs"), {
    type: "scatter",
    data: { datasets: datasets.concat(frontierDatasets) },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      interaction: { mode: "nearest", intersect: false },
      plugins: {
        legend: { position: "bottom", labels: { color: "#e6e6e6", boxWidth: 12 } },
        tooltip: {
          callbacks: {
            title: () => "",
            label: ctx => {
              const d = ctx.raw?.depth ?? "?";
              return `${ctx.dataset.label} @ ${d}:  pp2048 ${ctx.parsed.x.toFixed(2)},`
                + `  tg128 ${ctx.parsed.y.toFixed(2)}  (${metric})`;
            },
          },
        },
      },
      scales: {
        x: {
          type: xScale,
          title: { display: true, text: `pp2048 — ${metric}`, color: "#9aa3b2" },
          ticks: { color: "#9aa3b2" },
          grid: { color: "#262b36" },
          beginAtZero: xScale === "linear",
        },
        y: {
          type: yScale,
          title: { display: true, text: `tg128 — ${metric}`, color: "#9aa3b2" },
          ticks: { color: "#9aa3b2" },
          grid: { color: "#262b36" },
          beginAtZero: yScale === "linear",
        },
      },
    },
  });
}

// ====================================================================
// llama-benchy FACTOR — GPU A vs GPU B.
// Reads LLAMA_ROWS directly (not filteredLlamaRows, so the global GPU
// filter does not hide either side) and pairs models present on BOTH
// selected GPUs. Factor = "GPU A is N× faster than GPU B":
//   throughput metrics (t/s …):  A / B   (higher is better)
//   latency metrics (ms):        B / A   (lower is better, inverted so >1 ⇒ A wins)
// Honors the global quant (bits) and free-text filters on the model key.
// ====================================================================
const LF_LATENCY_METRICS = new Set(["ttfr (ms)", "est_ppt (ms)", "e2e_ttft (ms)"]);
const LF_ALL_METRICS = ["t/s", "t/s (req)", "peak t/s", "peak t/s (req)",
                        "ttfr (ms)", "est_ppt (ms)", "e2e_ttft (ms)"];
let lfSort = { col: null, dir: "desc" };

function lfEsc(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
// Strip a GPU prefix ("rtx5090-" / "gfx1151-") from a model name. Returns
// null when the model is not on that GPU (so unmatched models are dropped).
function lfModelKey(model, gpu) {
  const p = gpu + "-";
  return String(model || "").startsWith(p) ? model.slice(p.length) : null;
}
// key -> { test: { depth: { conc: row } } } for one GPU.
// Reads LLAMA_ROWS directly (the global GPU filter must not hide either
// side of the comparison), but honours the date filter: without it a
// factor would silently mix a run from one month with one from another.
function lfIndex(gpu) {
  const map = new Map();
  for (const r of LLAMA_ROWS) {
    if (!dateMatches(whenOfLlamaRow(r))) continue;
    const key = lfModelKey(r.model, gpu);
    if (key == null) continue;
    let t = map.get(key);
    if (!t) { t = {}; map.set(key, t); }
    (t[r.test]   || (t[r.test]   = {}));
    (t[r.test][r.depth] || (t[r.test][r.depth] = {}));
    t[r.test][r.depth][String(r.concurrency)] = r;
  }
  return map;
}
function lfRow(ent, test, depth, conc) {
  return ent && ent[test] && ent[test][depth] && ent[test][depth][conc] || null;
}
function lfGet(ent, test, depth, conc, metric) {
  const r = lfRow(ent, test, depth, conc);
  return r ? r[metric] : null;
}
function lfFactor(aVal, bVal, metric) {
  if (typeof aVal !== "number" || typeof bVal !== "number" || !aVal || !bVal) return null;
  return LF_LATENCY_METRICS.has(metric) ? bVal / aVal : aVal / bVal;
}
// Geometric mean of every d0 (base-depth) factor for a matched model:
// throughput A/B, latency B/A. Returns null when no comparable d0 cells.
function lfOverall(aEnt, bEnt) {
  let logs = 0, n = 0;
  for (const test of ["tg128", "pp2048"]) {
    for (const conc of ["1", "2", "4"]) {
      const ar = lfRow(aEnt, test, "d0", conc);
      const br = lfRow(bEnt, test, "d0", conc);
      if (!ar || !br) continue;
      for (const m of LF_ALL_METRICS) {
        const f = lfFactor(ar[m], br[m], m);
        if (f && f > 0) { logs += Math.log(f); n++; }
      }
    }
  }
  return n ? Math.exp(logs / n) : null;
}
// Geometric mean of a list of factors (ignores null/≤0). Returns null if none.
function lfGeomean(vals) {
  let logs = 0, n = 0;
  for (const f of vals) {
    if (typeof f === "number" && f > 0) { logs += Math.log(f); n++; }
  }
  return n ? Math.exp(logs / n) : null;
}
// Format a marginal-average factor for a header / row-key cell (muted, no heatmap).
function lfAvgStr(v) {
  return (v == null || !isFinite(v)) ? "—" : v.toFixed(2) + "×";
}
function lfCellTd(f) {
  if (f == null || !isFinite(f)) return '<td class="num lf">—</td>';
  const mag = Math.min(1, Math.abs(Math.log2(f)) / 3); // ~3 stops (8×)
  const a = (0.10 + 0.32 * mag).toFixed(2);
  const bg = f >= 1 ? `rgba(110,231,183,${a})` : `rgba(248,113,113,${a})`;
  const cls = f >= 1 ? "lf-win" : "lf-lose";
  return `<td class="num lf ${cls}" style="background:${bg}">${f.toFixed(2)}×</td>`;
}

function populateLfGpus() {
  const set = new Set(KNOWN_GPUS);
  for (const r of LLAMA_ROWS) {
    const g = gpuFromModel(r.model);
    if (g !== "other") set.add(g);
  }
  const gpus = sortGpus([...set]);
  for (const id of ["lfGpuA", "lfGpuB"]) {
    const sel = document.getElementById(id);
    const prev = sel.value;
    sel.innerHTML = "";
    gpus.forEach(g => {
      const o = document.createElement("option");
      o.value = g; o.textContent = g;
      sel.appendChild(o);
    });
    if (prev && gpus.includes(prev)) sel.value = prev;
  }
  const a = document.getElementById("lfGpuA");
  const b = document.getElementById("lfGpuB");
  if (gpus.includes("rtx5090")) a.value = "rtx5090"; else if (gpus.length) a.selectedIndex = 0;
  if (gpus.includes("gfx1151")) b.value = "gfx1151"; else if (gpus.length > 1) b.selectedIndex = 1;
  if (a.value && a.value === b.value) b.selectedIndex = (gpus.length > 1 ? 1 : 0);
}

function renderLlamaFactor() {
  const tbl = document.getElementById("lfTbl");
  const st  = document.getElementById("lfStatus");
  const gpuA = document.getElementById("lfGpuA").value;
  const gpuB = document.getElementById("lfGpuB").value;
  const view = document.getElementById("lfView").value;
  const matrixOnly = document.getElementById("lfMatrixOnly");
  if (matrixOnly) matrixOnly.style.display = view === "matrix" ? "" : "none";
  if (!gpuA || !gpuB || gpuA === gpuB) {
    tbl.innerHTML = "";
    st.textContent = "pick two different GPUs";
    return;
  }
  const aIdx = lfIndex(gpuA), bIdx = lfIndex(gpuB);
  let keys = [...aIdx.keys()].filter(k => bIdx.has(k))
    .filter(k => bitsMatch(bitsFromName(k)) && textMatches(k));

  let cols; // [{ key, label, get: (aEnt,bEnt) => factor|null }]
  if (view === "summary") {
    cols = [
      { key: "gen_c1", label: "gen c1 (t/s)",
        get: (a, b) => lfFactor(lfGet(a, "tg128",  "d0", "1", "t/s"),      lfGet(b, "tg128",  "d0", "1", "t/s"),      "t/s") },
      { key: "gen_c4",  label: "gen c4 t/s(req)",
        get: (a, b) => lfFactor(lfGet(a, "tg128",  "d0", "4", "t/s (req)"), lfGet(b, "tg128",  "d0", "4", "t/s (req)"), "t/s (req)") },
      { key: "pp_c1",   label: "prefill c1 (t/s)",
        get: (a, b) => lfFactor(lfGet(a, "pp2048", "d0", "1", "t/s"),      lfGet(b, "pp2048", "d0", "1", "t/s"),      "t/s") },
      { key: "pp_c4",   label: "prefill c4 t/s(req)",
        get: (a, b) => lfFactor(lfGet(a, "pp2048", "d0", "4", "t/s (req)"), lfGet(b, "pp2048", "d0", "4", "t/s (req)"), "t/s (req)") },
      { key: "overall", label: "overall (geo-mean d0)", get: (a, b) => lfOverall(a, b) },
    ];
  } else {
    const test   = document.getElementById("lfTest").value;
    const metric = document.getElementById("lfMetric").value;
    const combos = [
      ["d0", "1"], ["d0", "2"], ["d0", "4"],
      ["d8192", "1"], ["d8192", "2"], ["d8192", "4"],
      ["d16384", "1"], ["d16384", "2"], ["d16384", "4"],
    ];
    cols = combos.map(([d, c]) => ({
      key: `${d}_${c}`, label: `${d} c${c}`,
      get: (a, b) => lfFactor(lfGet(a, test, d, c, metric), lfGet(b, test, d, c, metric), metric),
    }));
  }

  // Newest run date per model key, for the date highlight (the date *filter*
  // is already applied by lfIndex).
  const whenByKey = new Map();
  for (const r of LLAMA_ROWS) {
    if (!dateMatches(whenOfLlamaRow(r))) continue;
    const key = lfModelKey(r.model, gpuA) ?? lfModelKey(r.model, gpuB);
    if (key == null) continue;
    const when = whenOfLlamaRow(r);
    if (!whenByKey.has(key)
        || (parseWhen(when) ?? -Infinity) > (parseWhen(whenByKey.get(key)) ?? -Infinity)) {
      whenByKey.set(key, when);
    }
  }
  let rows = keys.map(k => ({
    key: k,
    // the GPU filter never applies here (both GPUs are picked explicitly),
    // so a row is dimmed only by the quant / text / date highlights
    dim: dimmedNonGpu(bitsFromName(k), whenByKey.get(k) ?? "", k),
    vals: cols.map(c => c.get(aIdx.get(k), bIdx.get(k))),
  }));
  if (lfSort.col && cols.some(c => c.key === lfSort.col)) {
    const ci = cols.findIndex(c => c.key === lfSort.col);
    rows.sort((x, y) => {
      const a = x.vals[ci], b = y.vals[ci];
      if (a == null && b == null) return 0;
      if (a == null) return 1;     // nulls last
      if (b == null) return -1;
      return lfSort.dir === "asc" ? a - b : b - a;
    });
  } else {
    rows.sort((x, y) => x.key.localeCompare(y.key));
  }

  // Marginal geo-means: per-row (across the displayed columns) and
  // per-column (across the displayed rows). Shown in the column headers
  // (via .colrate) and the sticky row-key cell (via .rk-rate), reusing the
  // same styling as the per-test matrix tab.
  // column averages ignore faded (out-of-highlight) rows so the marginal
  // stats are independent of the highlight selection
  const colAvgs = cols.map((_, ci) =>
    lfGeomean(rows.filter(r => !r.dim).map(r => r.vals[ci])));
  const rowAvgs = rows.map(r => lfGeomean(r.vals));

  const head = "<thead><tr>" +
    [`<th class="rowkey" data-col="__key">model<span class="colrate">row avg</span></th>`]
      .concat(cols.map((c, ci) => {
        const sc = lfSort.col === c.key ? (lfSort.dir === "asc" ? "sort-asc" : "sort-desc") : "";
        return `<th class="${sc}" data-col="${c.key}">${c.label}<span class="colrate">avg ${lfAvgStr(colAvgs[ci])}</span></th>`;
      })).join("") + "</tr></thead>";
  const body = "<tbody>" + rows.map((r, ri) =>
    `<tr class="${r.dim ? "dim" : ""}"><td class="rowkey">${lfEsc(r.key)}<span class="rk-rate">${lfAvgStr(rowAvgs[ri])}</span></td>` +
    r.vals.map(f => lfCellTd(f)).join("") + "</tr>"
  ).join("") + "</tbody>";
  tbl.innerHTML = head + body;
  st.textContent = `${rows.length} models · ${gpuA} ÷ ${gpuB}  (>1 ⇒ ${gpuA} faster)`
    + hlSuffix(rows.filter(r => !r.dim).length);

  tbl.querySelectorAll("thead th").forEach(th => {
    const col = th.dataset.col;
    if (!col) return;
    th.addEventListener("click", () => {
      if (lfSort.col === col) lfSort.dir = lfSort.dir === "asc" ? "desc" : "asc";
      else { lfSort.col = col; lfSort.dir = "desc"; }
      renderLlamaFactor();
    });
  });
}

// Re-purpose plugin error-bars for horizontal bars (errorBarPlugin only handles vertical y).
// For indexAxis: 'y' the error bars need to be drawn along the x axis instead.
// Override with a more general implementation:
Object.assign(errorBarPlugin, {
  afterDatasetsDraw(chart) {
    const { ctx, scales, options } = chart;
    const horizontal = options.indexAxis === "y";
    const valScale = horizontal ? scales.x : scales.y;
    chart.data.datasets.forEach((ds, dsIdx) => {
      if (!ds.errors) return;
      const meta = chart.getDatasetMeta(dsIdx);
      ctx.save();
      ctx.strokeStyle = "rgba(230,230,230,0.7)";
      ctx.lineWidth = 1;
      meta.data.forEach((bar, i) => {
        const err = ds.errors[i];
        const val = ds.data[i];
        if (err == null || val == null) return;
        if (horizontal) {
          const y = bar.y;
          const xHi = valScale.getPixelForValue(val + err);
          const xLo = valScale.getPixelForValue(Math.max(0, val - err));
          ctx.beginPath();
          ctx.moveTo(xLo, y); ctx.lineTo(xHi, y);
          ctx.moveTo(xHi, y - 4); ctx.lineTo(xHi, y + 4);
          ctx.moveTo(xLo, y - 4); ctx.lineTo(xLo, y + 4);
          ctx.stroke();
        } else {
          const x = bar.x;
          const yHi = valScale.getPixelForValue(val + err);
          const yLo = valScale.getPixelForValue(Math.max(0, val - err));
          ctx.beginPath();
          ctx.moveTo(x, yHi); ctx.lineTo(x, yLo);
          ctx.moveTo(x - 4, yHi); ctx.lineTo(x + 4, yHi);
          ctx.moveTo(x - 4, yLo); ctx.lineTo(x + 4, yLo);
          ctx.stroke();
        }
      });
      ctx.restore();
    });
  },
});

let chartSeconds = null;
function renderSeconds() {
  const scale = document.getElementById("secondsScale").value;
  const datasets = filteredDatasets().map(d => {
    const label = `${d.folder} / ${d.baseName}`;
    const color = dimC(colorFor(label), dimmedDataset(d));
    return {
      label,
      data: d.rows.map(r => ({ x: r.test_cases, y: r.seconds_per_case })),
      borderColor: color,
      backgroundColor: color,
      tension: 0.2,
      pointRadius: 0,
      pointHoverRadius: 4,
      borderWidth: 2,
    };
  });
  if (chartSeconds) chartSeconds.destroy();
  chartSeconds = new Chart(document.getElementById("chartSeconds"), {
    type: "line",
    data: { datasets },
    options: commonOpts("seconds_per_case", false, scale),
  });
}

// Scatter: seconds_per_case (x) vs pass rate (y) — one point per test_case row,
// one series per benchmark file. Shows the speed/quality tradeoff per run.
let chartScatterPass = null;
function scatterPassPoints(metric, minTasks) {
  return filteredDatasets()
    .filter(d => tasksOf(d) >= minTasks)
    .map(d => {
      const tasks = tasksOf(d);
      const base = `${d.folder} / ${d.baseName}`;
      // Only the last (most up-to-date) row per benchmark file.
      const last = [...d.rows]
        .reverse()
        .find(r => typeof r.seconds_per_case === "number"
                 && typeof r[metric] === "number");
      return last ? {
        gpu: gpuFromDataset(d),
        dim: dimmedDataset(d),
        dimNonGpu: dimmedNonGpuDataset(d),
        label: `${base}  [${tasks}]`,
        color: dimC(colorFor(base), dimmedDataset(d)),
        x: last.seconds_per_case,
        y: last[metric],
      } : null;
    })
    .filter(Boolean);
}
function buildScatterPassDatasets(metric, minTasks) {
  return scatterPassPoints(metric, minTasks).map(p => ({
    label: p.label,
    data: [{ x: p.x, y: p.y }],
    borderColor: p.color,
    backgroundColor: p.color,
    pointRadius: 5,
    pointHoverRadius: 8,
    showLine: false,
  }));
}
// Frontier barrier per GPU: a point is on its GPU's Pareto frontier when no
// other point of the same GPU is faster-or-equal AND has a higher-or-equal
// pass rate (at least one strict). Connected in speed order the frontier
// points form a barrier — every other same-GPU point lies on or below it.
const GPU_FRONTIER_COLORS = {
  rtx5090: "#ff9f43",
  gfx1151: "#4ecdc4",
  other:   "#9aa3b2",
};
function buildScatterPassFrontierDatasets(metric, minTasks) {
  const byGpu = new Map();
  scatterPassPoints(metric, minTasks).forEach(p => {
    if (!byGpu.has(p.gpu)) byGpu.set(p.gpu, []);
    byGpu.get(p.gpu).push(p);
  });
  return [...byGpu.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([gpu, all]) => {
      const pts = all.filter(p => !p.dimNonGpu);
      const frontier = pts.filter(p => !pts.some(q =>
        (q.x <= p.x && q.y >= p.y) && (q.x < p.x || q.y > p.y)));
      frontier.sort((a, b) => a.x - b.x || a.y - b.y);
      const color = dimC(GPU_FRONTIER_COLORS[gpu] || colorFor(`frontier:${gpu}`),
                         dimmedGpu(gpu));
      return {
        label: `frontier: ${gpu}`,
        data: frontier.map(p => ({ x: p.x, y: p.y })),
        borderColor: color,
        backgroundColor: color,
        showLine: true,
        tension: 0,
        borderDash: [6, 4],
        borderWidth: 2,
        pointRadius: 2.5,
        pointHoverRadius: 5,
        fill: false,
      };
    });
}
function renderScatterPass() {
  const metric   = document.getElementById("scatterPassMetric").value;
  const minTasks = Math.max(0, Number(document.getElementById("scatterPassMinTasks").value) || 0);
  const scale    = document.getElementById("scatterPassScale").value;
  const pointDatasets = buildScatterPassDatasets(metric, minTasks);
  const datasets = [
    ...pointDatasets,
    ...buildScatterPassFrontierDatasets(metric, minTasks),
  ];
  const visibleRuns = pointDatasets.length;
  const hidden = filteredDatasets().length - visibleRuns;
  document.getElementById("scatterPassStatus").textContent =
    `${visibleRuns} points` + (hidden ? `  (${hidden} hidden by min tasks)` : "")
    + hlSuffix(scatterPassPoints(metric, minTasks).filter(p => !p.dim).length);
  if (chartScatterPass) chartScatterPass.destroy();
  chartScatterPass = new Chart(document.getElementById("chartScatterPass"), {
    type: "scatter",
    data: { datasets },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      interaction: { mode: "nearest", intersect: false },
      plugins: {
        legend: {
          position: "bottom",
          labels: { color: "#e6e6e6", boxWidth: 12 },
        },
        tooltip: {
          callbacks: {
            title: () => "",
            label: ctx => {
              const v = ctx.parsed;
              return `${ctx.dataset.label}:  ${v.x.toFixed(1)} s/case,  ${v.y.toFixed(1)}%`;
            },
          },
        },
      },
      scales: {
        x: {
          type: scale,
          title: { display: true, text: "Seconds per test case", color: "#9aa3b2" },
          ticks: { color: "#9aa3b2" },
          grid: { color: "#262b36" },
        },
        y: {
          type: "linear",
          title: { display: true, text: `${metric} (%)`, color: "#9aa3b2" },
          ticks: { color: "#9aa3b2", callback: v => `${v}%` },
          grid: { color: "#262b36" },
          min: 0,
          max: 100,
        },
      },
    },
  });
}

// Horizontal one-sided whisker on the pass_rate_2 bar: from pass_rate_2
// (the bar's right end) out to theoretical_pass_rate_2, showing how high the
// value could be if no infrastructure error had occurred. A second,
// colored cap-only marker sits at effective_pass_rate_2 (passes relative
// to completed runs only — technical failures excluded from the
// denominator). Reads dataset.theoretical / dataset.effective. Adds no new
// dataset and no vertical height — the whisker is drawn over the existing
// bar, in the empty space to its right.
const ptableTheoreticalPlugin = {
  id: "ptableTheoretical",
  afterDatasetsDraw(chart) {
    const { ctx, scales } = chart;
    const xScale = scales.x;
    chart.data.datasets.forEach((ds, dsIdx) => {
      if (!ds.theoretical) return;
      const meta = chart.getDatasetMeta(dsIdx);
      ctx.save();
      meta.data.forEach((bar, i) => {
        const theo = ds.theoretical[i];
        const eff = ds.effective ? ds.effective[i] : null;
        const poison = ds.harnessPoisoned ? ds.harnessPoisoned[i] : null;
        const val = ds.data[i];
        if (val == null) return;
        const y = bar.y;
        const h = Number.isFinite(bar.height) ? bar.height : 0;
        const cap = Math.min(4, h / 2 - 0.5);       // cap stays within the bar
        const x1 = xScale.getPixelForValue(val);     // end of the pass_rate_2 bar
        if (theo != null && theo > val) {
          const x2 = xScale.getPixelForValue(theo);  // theoretical value
          ctx.strokeStyle = "rgba(230,230,230,0.85)";
          ctx.lineWidth = 1;
          ctx.setLineDash([]);
          ctx.beginPath();
          ctx.moveTo(x1, y); ctx.lineTo(x2, y);        // whisker stem
          if (cap > 0) {
            ctx.moveTo(x2, y - cap); ctx.lineTo(x2, y + cap); // cap at theoretical end
          }
          ctx.stroke();
        }
        // effective pass rate: vertical tick in a distinct, strong color —
        // twice the whisker's cap height (but never taller than the bar)
        // plus a bright outline so it pops against the dark background
        if (eff != null && eff > val) {
          const x3 = xScale.getPixelForValue(eff);
          const cap2 = Math.min(2 * cap + 1, h / 2 - 0.5);
          if (cap2 > 0) {
            // glow halo first (under the core tick), extending past it
            ctx.strokeStyle = "rgba(255,179,71,0.30)";
            ctx.lineWidth = 6;
            ctx.setLineDash([]);
            ctx.beginPath();
            ctx.moveTo(x3, y - cap2 - 2); ctx.lineTo(x3, y + cap2 + 2);
            ctx.stroke();
            ctx.strokeStyle = "rgba(255,179,71,0.95)";
            ctx.lineWidth = 2;
            ctx.beginPath();
            ctx.moveTo(x3, y - cap2); ctx.lineTo(x3, y + cap2);
            ctx.stroke();
          }
        }
        // harness-poisoned run: magenta strip drawn ACROSS the whole bar
        // — the measurement itself is invalid, so the entire value (not
        // just a gap) is flagged, matching the ⚠harness(N) label suffix.
        if (poison != null && poison > 0 && Number.isFinite(h) && h > 2) {
          ctx.strokeStyle = "rgba(232,121,249,0.95)";
          ctx.lineWidth = 1;
          ctx.setLineDash([3, 3]);
          ctx.strokeRect(bar.x + 0.5, y - h / 2 + 0.5,
            Math.max(2, bar.width - 1), Math.max(2, h - 1));
          ctx.setLineDash([]);
        }
      });
      ctx.restore();
    });
  },
};

let chartPtable = null;
function renderPtable() {
  const sort = document.getElementById("ptableSort").value;
  const minTasks = Math.max(0, Number(document.getElementById("ptableMinTasks").value) || 0);
  const allItems = filteredDatasets().map(d => {
    const last = d.rows[d.rows.length - 1] || {};
    const tasks = typeof last.test_cases === "number" ? last.test_cases : d.rows.length;
    const harness = harnessInfoOf(d);
    return {
      baseName: `${d.folder} / ${d.baseName}`,
      name: `${d.folder} / ${d.baseName}  [${tasks}]${harness ? ` ⚠harness(${harness.poisoned})` : ""}`,
      dim: dimmedDataset(d),
      tasks,
      pass_rate_1: typeof last.pass_rate_1 === "number" ? last.pass_rate_1 : 0,
      pass_rate_2: typeof last.pass_rate_2 === "number" ? last.pass_rate_2 : 0,
      theoretical_pass_rate_2: typeof last.theoretical_pass_rate_2 === "number"
        ? last.theoretical_pass_rate_2 : null,
      effective_pass_rate_2: typeof last.effective_pass_rate_2 === "number"
        ? last.effective_pass_rate_2 : null,
      harness_poisoned: harness ? harness.poisoned : null,
    };
  });
  const items = allItems.filter(i => i.tasks >= minTasks);
  const [key, dir] = sort.includes("-")
    ? sort.split("-")
    : [sort, "asc"];
  items.sort((a, b) => {
    if (key === "name") return a.baseName.localeCompare(b.baseName);
    const diff = a[key] - b[key];
    return dir === "desc" ? -diff : diff;
  });

  const hidden = allItems.length - items.length;
  document.getElementById("ptableStatus").textContent =
    `${items.length} runs` + (hidden ? `  (${hidden} hidden by min tasks)` : "")
    + hlSuffix(items.filter(i => !i.dim).length);

  const labels = items.map(i => i.name);
  const data1 = items.map(i => i.pass_rate_1);
  const data2 = items.map(i => i.pass_rate_2);
  const theoretical = items.map(i => i.theoretical_pass_rate_2);
  const effective = items.map(i => i.effective_pass_rate_2);
  const harnessPoisoned = items.map(i => i.harness_poisoned);

  if (chartPtable) chartPtable.destroy();
  chartPtable = new Chart(document.getElementById("chartPtable"), {
    type: "bar",
    plugins: [ptableTheoreticalPlugin],
    data: {
      labels,
      datasets: [
        { label: "pass_rate_1",
          data: data1,
          backgroundColor: items.map(i => dimC("rgba(110,168,254,0.7)", i.dim)),
          borderColor: items.map(i => dimC("rgba(110,168,254,1)", i.dim)),
          borderWidth: 1 },
        { label: "pass_rate_2",
          data: data2,
          theoretical,
          effective,
          harnessPoisoned,
          backgroundColor: items.map(i => dimC("rgba(94,196,143,0.7)", i.dim)),
          borderColor: items.map(i => dimC("rgba(94,196,143,1)", i.dim)),
          borderWidth: 1 },
      ],
    },
    options: {
      indexAxis: "y",
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: { position: "top", labels: { color: "#e6e6e6" } },
        tooltip: {
          callbacks: {
            title: ctxs => {
              const i = ctxs[0]?.dataIndex;
              return i != null ? `${items[i].baseName}  (${items[i].tasks} tasks)` : "";
            },
            label: ctx => {
              const v = `${ctx.dataset.label}: ${ctx.parsed.x.toFixed(1)}%`;
              if (ctx.dataset.label === "pass_rate_2") {
                const t = items[ctx.dataIndex]?.theoretical_pass_rate_2;
                const e = items[ctx.dataIndex]?.effective_pass_rate_2;
                const extra = [];
                if (typeof t === "number" && t > ctx.parsed.x) {
                  extra.push(`theoretical: ${t.toFixed(1)}%`);
                }
                if (typeof e === "number" && e > ctx.parsed.x) {
                  extra.push(`effective (completed runs): ${e.toFixed(1)}%`);
                }
                const hp = items[ctx.dataIndex]?.harness_poisoned;
                if (typeof hp === "number" && hp > 0) {
                  extra.push(`⚠ ${hp} test(s) failed due to a BROKEN HARNESS (container toolchain) — results not comparable`);
                }
                return extra.length ? `${v}  (${extra.join(", ")})` : v;
              }
              return v;
            },
          },
        },
      },
      scales: {
        x: {
          title: { display: true, text: "pass rate (%)", color: "#9aa3b2" },
          ticks: { color: "#9aa3b2", callback: v => `${v}%` },
          grid: { color: "#262b36" },
          beginAtZero: true,
          max: 100,
        },
        y: {
          ticks: { color: "#e6e6e6", autoSkip: false, font: { size: 11 } },
          grid: { color: "#262b36" },
        },
      },
    },
  });
}

function renderTokens() {
  const metric   = document.getElementById("tokenMetric").value;
  const scale    = document.getElementById("tokenScale").value;
  const perSec   = document.getElementById("tokenPerSec").checked;
  const datasets = buildTokenDatasets(metric, perSec);
  if (chartTokens) chartTokens.destroy();
  let title = metric === "total_tokens"
    ? "prompt + completion tokens (cumulative)"
    : `${metric} (cumulative)`;
  if (perSec) title = `${metric} / seconds_per_case`;
  chartTokens = new Chart(document.getElementById("chartTokens"), {
    type: "line",
    data: { datasets },
    options: commonOpts(title, false, scale),
  });
}

// Free-text wildcard pattern boxes (debounced so typing stays responsive).
// The Filter box hides non-matching entries; the Highlight box fades them.
(function () {
  const el = document.getElementById("textFilter");
  let t = null;
  el.addEventListener("input", () => {
    clearTimeout(t);
    t = setTimeout(() => { setTextFilter(el.value); updateStatus(); renderAll(); }, 150);
  });
  const hel = document.getElementById("textHi");
  let ht = null;
  hel.addEventListener("input", () => {
    clearTimeout(ht);
    ht = setTimeout(() => { setHighlightText(hel.value); renderAll(); }, 150);
  });
})();

document.getElementById("passView").addEventListener("change", renderPass);
document.getElementById("passMetric").addEventListener("change", renderPass);
document.getElementById("passMinTasks").addEventListener("input", renderPass);
document.getElementById("ptableSort").addEventListener("change", renderPtable);
document.getElementById("ptableMinTasks").addEventListener("input", renderPtable);
document.getElementById("tokenMetric").addEventListener("change", renderTokens);
document.getElementById("tokenScale").addEventListener("change", renderTokens);
document.getElementById("tokenPerSec").addEventListener("change", renderTokens);
document.getElementById("secondsScale").addEventListener("change", renderSeconds);
["scatterPassMetric", "scatterPassScale"].forEach(id =>
  document.getElementById(id).addEventListener("change", renderScatterPass));
document.getElementById("scatterPassMinTasks").addEventListener("input", renderScatterPass);
["llamaTest", "llamaDepth", "llamaConc", "llamaMetric", "llamaSort"].forEach(id =>
  document.getElementById(id).addEventListener("change", renderLlama));
["lgraphTest", "lgraphConc", "lgraphMetric", "lgraphScale"].forEach(id =>
  document.getElementById(id).addEventListener("change", renderLlamaGraph));
["lvsConc", "lvsMetric", "lvsDepth", "lvsXScale", "lvsYScale"].forEach(id =>
  document.getElementById(id).addEventListener("change", renderLlamaVs));
["lfGpuA", "lfGpuB", "lfView", "lfTest", "lfMetric"].forEach(id =>
  document.getElementById(id).addEventListener("change", renderLlamaFactor));
["gridTest", "gridScale", "gridModel"].forEach(id =>
  document.getElementById(id).addEventListener("change", renderGrid));
["bitMin", "bitMax"].forEach(id =>
  document.getElementById(id).addEventListener("input", applyBitFilter));
["hbitMin", "hbitMax"].forEach(id =>
  document.getElementById(id).addEventListener("input", applyHiBitFilter));

const BASE_READY = (async () => {
  statusEl.textContent = "loading benchmark sources…";
  await Promise.allSettled([
    (async () => {
      try {
        DATA_FILES = await loadManifest();
        DATASETS = await loadAll();
      } catch (error) {
        BASE_ERRORS.push(String(error));
        errorsEl.textContent += (errorsEl.textContent ? "\n" : "") + String(error);
      }
    })(),
    loadLlama(),
  ]);
  updateStatus();
  populateGpuFilter();
  populateGpuHighlight();
  populateLfGpus();
  applyBitFilter();
  return { errors: BASE_ERRORS };
})();
