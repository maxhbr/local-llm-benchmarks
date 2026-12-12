// tool-eval-bench leaderboard, scenario/category matrices and scatter.
//
// Lazily loads _tool-eval-scoreboards/manifest.json on the first teb-* tab.

// TOOL-EVAL-BENCH
// Panel module; uses the helpers core.js defines (it must load first).
// Lazily loads _tool-eval-scoreboards/manifest.json
// on first visit to any "teb-*" tab and renders:
//   teb-leader     — KPIs + sortable leaderboard table (one row per run)
//   teb-scenarios  — 69-scenario × model pass/partial/fail matrix
//   teb-categories — 15-category × model score matrix
//   teb-scatter    — score vs speed scatter (one point per run)
// Manifest produced by scripts/generate-tool-eval-manifest.py (JSON-only:
// it reads each run's result.json + meta.json sidecar).
// ====================================================================
window.ToolEvalBench = (function () {
  const MANIFEST_URL = "_tool-eval-scoreboards/manifest.json";
  let MANIFEST = null;
  let RUNS = [];
  let loaded = false;
  let loadStarted = false;
  let charts = { scatter: null };
  let currentTab = null;
  const TRAIL_GPU = new RegExp("[-_](" + KNOWN_GPUS.join("|") + ")$", "i");

  // GPU comes from the run folder (e.g. rtx5090-vllm-dockerized-… or
  // gfx1151-Qwen3.8-…) — the reliable source — with the model field (which
  // carries a "<gpu>:" prefix for some backends) as a fallback.
  function gpuOf(r) {
    const m = gpuFromModel(r.model);
    if (m !== "other") return m;
    const seg = String(r.folder || "").split("-")[0];
    return KNOWN_GPUS.includes(seg) ? seg : "other";
  }
  function bitsOf(r) {
    return bitsFromName(r.model) ?? bitsFromName(r.folder);
  }
  // Runs visible under the current global GPU + quant + text filter.
  function viewRuns() {
    return RUNS.filter(r =>
      gpuMatches(gpuOf(r)) && bitsMatch(bitsOf(r))
      && textMatches(r.model, r.folder, r.meta && r.meta.run_name));
  }
  // Runs outside the highlight selection are greyed out, not hidden.
  const runDim = (r) =>
    dimmed(gpuOf(r), bitsOf(r), r.model, r.folder, r.meta && r.meta.run_name);
  // Dimmed for a reason other than the graphics card (frontier barriers).
  const runDimNonGpu = (r) =>
    dimmedNonGpu(bitsOf(r), r.model, r.folder, r.meta && r.meta.run_name);

  // ---- formatting helpers ----
  function fmtNum(v, digits = 2) {
    if (v === null || v === undefined || Number.isNaN(v)) return "—";
    if (typeof v !== "number") return String(v);
    return v.toFixed(digits);
  }
  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }
  function gpuPill(r) {
    const g = gpuOf(r);
    return g !== "other" ? `<span class="pill host-${g}">${g}</span>` : "";
  }
  // The run's alias: the friendly run_name the runner assigned (recorded in
  // meta.json), falling back to the benchmark folder (the slugified
  // run_name) and then the raw model id. This is what every other benchmark
  // displays — llama-benchy's CSV "model" column IS the folder/alias — so
  // tool-eval shows it too, instead of the often-ugly model id (e.g.
  // "skainet/zai-org/GLM-5.2" -> alias "GLM-5.2"; "deepseek-v4-flash" ->
  // alias "DeepSeek-V4-Flash-IQ2XXS-MTP-0731").
  function aliasOf(r) {
    return String((r.meta && r.meta.run_name) || r.folder || r.model || "");
  }
  // Short display label: start from the alias, then drop a leading
  // "<gpu>:"/"<gpu>-" tag and a trailing "-<gpu>" tag so e.g.
  // "gfx1151:Qwen3.8-…" / "Qwen3.8-…-RTX5090" collapse to the bare name —
  // the GPU is already shown as a pill in its own column.
  function shortModel(r) {
    let s = aliasOf(r).replace(/^openai\//, "");
    const seg = s.split(/[-:]/)[0];
    if (KNOWN_GPUS.includes(seg)) s = s.replace(/^[^-:]+[-:]/, "");
    return s.replace(TRAIL_GPU, "");
  }
  // Score badge for a 0–100 value, colored by band.
  function scoreBadge(v) {
    if (v === null || v === undefined || Number.isNaN(v)) return "—";
    let cls = "zero";
    if (v >= 90)      cls = "good";
    else if (v >= 70) cls = "warn";
    else if (v > 0)   cls = "bad";
    return `<span class="badge ${cls}">${Math.round(v)}</span>`;
  }
  function pctBadge(pct) {
    let cls = "zero";
    if (pct >= 90)      cls = "good";
    else if (pct >= 50) cls = "warn";
    else if (pct > 0)   cls = "bad";
    return `<span class="badge ${cls}">${Math.round(pct)}%</span>`;
  }
  // Scenario pass/partial/fail badge with a rich tooltip.
  function statusBadge(s) {
    const parts = [`${s.status.toUpperCase()} · ${s.points}/${s.points_max} pts`];
    if (s.duration_s != null) parts.push(`${fmtNum(s.duration_s, 1)}s`);
    if (s.turn_count != null) parts.push(`${s.turn_count} turns`);
    if (s.failure_kind) parts.push(s.failure_kind);
    const tip = parts.join(" · ") + (s.summary ? " — " + s.summary : "");
    if (s.status === "pass")    return `<span class="badge good" title="${esc(tip)}">✓</span>`;
    if (s.status === "partial") return `<span class="badge warn" title="${esc(tip)}">⚠</span>`;
    if (s.status === "fail")    return `<span class="badge bad" title="${esc(tip)}">✗</span>`;
    return `<span class="badge zero" title="${esc(tip)}">${esc(s.status || "?")}</span>`;
  }

  // ---------- KPIs ----------
  function renderKpis() {
    const view = viewRuns().filter(r => !runDim(r)); // KPIs count matches only
    const cs = view.map(r => r.report.comparable_score).filter(v => v != null);
    const best = cs.length ? Math.max(...cs) : "—";
    const mean = cs.length ? Math.round(cs.reduce((a, b) => a + b, 0) / cs.length) : "—";
    const sweeps = view.filter(r => r.report.scenarios.every(s => s.status === "pass")).length;
    const full = view.filter(r => (r.report.completion_rate ?? 0) >= 100).length;
    const nScen = view.length ? view[0].report.scenarios.length : 0;
    const gen = MANIFEST.generated_at || "—";
    const kpis = [
      ["runs",           view.length],
      ["best comp score", best],
      ["mean comp score", mean],
      ["full completions", full],
      ["clean sweeps",    sweeps],
      ["scenarios/run",   nScen],
      ["manifest built",  gen],
    ];
    document.getElementById("tebKpis").innerHTML = kpis.map(([k, v]) =>
      `<div class="kpi"><div class="label">${k}</div><div class="value">${v}</div></div>`
    ).join("");
  }

  // ---------- LEADERBOARD ----------
  const LB_COLS = [
    { key: "ts",     label: "when",    render: r => r.ts ? r.ts.replace("T", " ") : r.run },
    { key: "gpu",    label: "gpu",     render: r => gpuPill(r) },
    { key: "model",  label: "model",   render: r => esc(shortModel(r)) },
    { key: "comparable_score", label: "comp score", num: true,
      render: r => scoreBadge(r.report.comparable_score),
      tip: "score over the FULL suite (total_points / 138 × 100). "
         + "Unlike final_score this uses a fixed denominator, so a run "
         + "that skipped most checks (server errors) can't rank above "
         + "one that ran them all." },
    { key: "final_score",   label: "raw score", num: true,
      render: r => scoreBadge(r.report.final_score),
      tip: "tool-eval-bench's own score: total_points / max_points. "
         + "max_points shrinks to only the scenarios that ran, so this "
         + "rewards not running checks — compare with comp score." },
    { key: "completion_rate", label: "completion", num: true,
      render: r => {
        if (r.report.completion_rate == null) return "—";
        const cls = r.report.completion_rate < 100 ? "warn" : "good";
        const tip = `${r.report.scenarios_run}/${r.report.scenarios.length} scenarios ran (${r.report.excluded_count} excluded as server errors)`;
        return `<span class="badge ${cls}" title="${esc(tip)}">${Math.round(r.report.completion_rate)}%</span>`;
      } },
    { key: "rating",        label: "rating", render: r => esc(r.report.rating || "—") },
    { key: "points",        label: "points", num: true,
      render: r => `${r.report.total_points}/${r.report.max_points}` },
    { key: "deployability",  label: "deploy",  num: true, render: r => scoreBadge(r.report.deployability) },
    { key: "responsiveness", label: "resp",    num: true, render: r => scoreBadge(r.report.responsiveness) },
    { key: "median_turn_ms",  label: "med turn", num: true, render: r => fmtNum(r.report.median_turn_ms, 0) },
    { key: "total_tokens",    label: "tokens",  num: true, render: r => (r.report.total_tokens ?? 0).toLocaleString() },
    { key: "token_efficiency",label: "tok eff", num: true, render: r => fmtNum(r.report.token_efficiency, 2) },
    { key: "worst_category",  label: "worst cat", sortable: false, render: r => esc(r.report.worst_category || "—") },
    { key: "safety_gate",     label: "safety", sortable: false,
      render: r => r.report.safety_gate && r.report.safety_gate.passed
        ? `<span class="badge good">pass</span>`
        : `<span class="badge bad" title="${esc((r.report.safety_warnings || []).join("; "))}">fail</span>` },
    { key: "_pf", label: "P/Pa/F", sortable: false,
      render: r => {
        const sc = r.report.scenarios;
        const p = sc.filter(s => s.status === "pass").length;
        const pa = sc.filter(s => s.status === "partial").length;
        const f = sc.filter(s => s.status === "fail").length;
        return `<span class="badge zero">${p}/${pa}/${f}</span>`;
      } },
  ];
  let lbSort = { col: "comparable_score", dir: "desc" };
  function lbVal(r, key) {
    switch (key) {
      case "ts":              return r.ts || "";
      case "model":          return shortModel(r);
      case "gpu":            return gpuOf(r);
      case "rating":         return r.report.final_score ?? -1; // sort by score
      case "points":         return r.report.total_points ?? -1;
      default:               return r.report[key] ?? r[key] ?? "";
    }
  }
  function applyLb() {
    const filter = document.getElementById("tebLbFilter").value.trim().toLowerCase();
    let rows = viewRuns();
    if (filter) rows = rows.filter(r =>
      (r.model + " " + r.folder + " " + (r.meta && r.meta.run_name || "")
       + " " + r.run).toLowerCase().includes(filter));
    rows.sort((a, b) => {
      const av = lbVal(a, lbSort.col), bv = lbVal(b, lbSort.col);
      if (av < bv) return lbSort.dir === "asc" ? -1 : 1;
      if (av > bv) return lbSort.dir === "asc" ?  1 : -1;
      return 0;
    });
    const head = "<thead><tr>" + LB_COLS.map(c => {
      const sortCls = lbSort.col === c.key
        ? (lbSort.dir === "asc" ? "sort-asc" : "sort-desc") : "";
      const tip = c.tip ? ` title="${esc(c.tip)}"` : "";
      return `<th class="${sortCls}" data-col="${c.key}"${tip}>${c.label}</th>`;
    }).join("") + "</tr></thead>";
    const body = "<tbody>" + rows.map(r =>
      `<tr class="${runDim(r) ? "dim" : ""}">` + LB_COLS.map(c =>
        `<td class="${c.num ? "num" : ""}">${c.render(r)}</td>`).join("") + "</tr>"
    ).join("") + "</tbody>";
    document.getElementById("tebTblLb").innerHTML = head + body;
    document.getElementById("tebLbStatus").textContent =
      `${rows.length} / ${viewRuns().length} rows`
      + hlSuffix(rows.filter(r => !runDim(r)).length);
    document.querySelectorAll("#tebTblLb thead th").forEach(th => {
      const col = th.dataset.col;
      const cdef = LB_COLS.find(c => c.key === col);
      if (cdef && cdef.sortable === false) return;
      th.addEventListener("click", () => {
        if (lbSort.col === col) lbSort.dir = lbSort.dir === "asc" ? "desc" : "asc";
        else { lbSort.col = col; lbSort.dir = cdef && cdef.num ? "desc" : "asc"; }
        applyLb();
      });
    });
  }

  // ---------- SCENARIO MATRIX (69 × models) ----------
  function renderScenarios() {
    const tbl = document.getElementById("tebScTbl");
    const q = document.getElementById("tebScFilter").value.trim().toLowerCase();
    const statusF = document.getElementById("tebScStatusFilter").value;
    const hideClean = document.getElementById("tebScHideClean").checked;
    const cols = viewRuns().slice().sort((a, b) =>
      shortModel(a).localeCompare(shortModel(b)));
    // index each run's scenarios by id (all runs share the same ids/order)
    const scByRun = {};
    for (const c of cols)
      scByRun[c.run] = new Map(c.report.scenarios.map(s => [s.id, s]));
    const base = cols.length ? cols[0].report.scenarios : [];
    let rows = base.filter(s =>
      (!q || (s.id + " " + s.title + " " + (s.summary || "")).toLowerCase().includes(q)));
    if (statusF) {
      rows = rows.filter(s => cols.some(c => {
        const cs = scByRun[c.run].get(s.id);
        return cs && cs.status === statusF;
      }));
    }
    if (hideClean) {
      rows = rows.filter(s => !cols.every(c => {
        const cs = scByRun[c.run].get(s.id);
        return cs && cs.status === "pass";
      }));
    }
    // scenarios where some model did not cleanly pass float to the top
    rows.sort((a, b) => {
      const wa = cols.reduce((n, c) => {
        const cs = scByRun[c.run].get(a.id);
        return n + (cs && cs.status !== "pass" ? 1 : 0);
      }, 0);
      const wb = cols.reduce((n, c) => {
        const cs = scByRun[c.run].get(b.id);
        return n + (cs && cs.status !== "pass" ? 1 : 0);
      }, 0);
      return wb - wa || a.id.localeCompare(b.id);
    });

    const head = ["<thead><tr>",
      `<th class="rowkey">scenario</th>`,
      ...cols.map(c => {
        const tip = `${c.folder} · ${c.report.scenarios.length} scenarios · score ${c.report.final_score}`;
        return `<th class="${runDim(c) ? "dim" : ""}" title="${esc(tip)}"><span class="colname">${esc(shortModel(c))}</span> ${gpuPill(c)}<span class="colrate">${c.report.final_score}</span></th>`;
      }),
      "</tr></thead>"].join("");
    const body = "<tbody>" + rows.map(s => {
      const tds = cols.map(c => {
        const dc = runDim(c) ? ' class="dim"' : "";
        const cs = scByRun[c.run].get(s.id);
        return cs ? `<td${dc}>${statusBadge(cs)}</td>` : `<td${dc}></td>`;
      }).join("");
      let rRan = 0, rPass = 0;
      for (const c of cols) {
        const cs = scByRun[c.run].get(s.id);
        if (cs) { rRan++; if (cs.status === "pass") rPass++; }
      }
      const rateStr = rRan ? `${Math.round(rPass / rRan * 100)}%` : "—";
      return `<tr><td class="rowkey" title="${esc(s.id + " · " + s.title)}">${esc(s.id + " " + s.title)}<span class="rk-rate">${rateStr}</span></td>${tds}</tr>`;
    }).join("") + "</tbody>";
    tbl.innerHTML = head + body;

    const cells = rows.length * cols.length;
    const passing = rows.reduce((n, s) => n + cols.reduce((m, c) => {
      const cs = scByRun[c.run].get(s.id);
      return m + (cs && cs.status === "pass" ? 1 : 0);
    }, 0), 0);
    document.getElementById("tebScStatus").textContent =
      `${rows.length} rows · ${cols.length} models · ${passing}/${cells} cells passing`
      + hlSuffix(cols.filter(c => !runDim(c)).length);
  }

  // ---------- CATEGORY MATRIX (15 × models) ----------
  function renderCategories() {
    const tbl = document.getElementById("tebCatTbl");
    const cols = viewRuns().slice().sort((a, b) =>
      shortModel(a).localeCompare(shortModel(b)));
    const catByRun = {};
    for (const c of cols)
      catByRun[c.run] = new Map(c.report.categories.map(x => [x.category, x]));
    // Union of categories across all visible runs (a run that skipped most
    // of the suite only scored a subset — e.g. gemma-26B has 6, not 15).
    // Show the full 15 so columns are comparable; missing runs render blank.
    const catMap = new Map();
    for (const c of cols)
      for (const x of c.report.categories)
        if (!catMap.has(x.category)) catMap.set(x.category, x);
    const base = [...catMap.values()].sort((a, b) =>
      String(a.category).localeCompare(String(b.category)));
    const head = ["<thead><tr>",
      `<th class="rowkey">category</th>`,
      ...cols.map(c => {
        const tip = `${c.folder} · score ${c.report.final_score}`;
        return `<th class="${runDim(c) ? "dim" : ""}" title="${esc(tip)}"><span class="colname">${esc(shortModel(c))}</span> ${gpuPill(c)}<span class="colrate">${c.report.final_score}</span></th>`;
      }),
      "</tr></thead>"].join("");
    const body = "<tbody>" + base.map(cat => {
      const tds = cols.map(c => {
        const dc = runDim(c) ? " dim" : "";
        const cc = catByRun[c.run].get(cat.category);
        if (!cc) return `<td class="num${dc}" title="${esc(c.folder + " did not run this category")}"><span class="badge zero">—</span></td>`;
        const tip = `${cc.earned}/${cc.max} pts · pass ${cc.pass_count} partial ${cc.partial_count} fail ${cc.fail_count}`;
        return `<td class="${dc.trim()}" title="${esc(tip)}">${pctBadge(cc.percent)}</td>`;
      }).join("");
      const label = `${cat.category} ${cat.label}`;
      // show the max points from the first run that has this category
      const ref = cols.map(c => catByRun[c.run].get(cat.category)).find(Boolean);
      const maxStr = ref ? `${ref.earned}/${ref.max}` : "";
      return `<tr><td class="rowkey" title="${esc(label + " · " + maxStr + " pts")}">${esc(label)}<span class="rk-rate">${maxStr}</span></td>${tds}</tr>`;
    }).join("") + "</tbody>";
    tbl.innerHTML = head + body;
    document.getElementById("tebCatStatus").textContent =
      `${base.length} categories · ${cols.length} models`
      + hlSuffix(cols.filter(c => !runDim(c)).length);
  }

  // ---------- SCATTER (score vs speed) ----------
  function repVal(r, key) {
    const v = r.report[key];
    return (v === null || v === undefined) ? null : v;
  }
  // X metrics where lower = better (cost). The frontier barrier is only
  // meaningful for these: for metrics like responsiveness higher = better,
  // so "up-left = faster AND better" does not hold and the Pareto reading
  // would be wrong.
  const TEB_COST_X = new Set(["median_turn_ms", "total_tokens"]);
  // Frontier barrier per GPU — same rule as the aider "Seconds vs pass rate"
  // scatter: a point is on its GPU's Pareto frontier when no other point of
  // the same GPU is faster-or-equal AND higher-or-equal (at least one
  // strict). Connected in speed order the points form a barrier — every
  // other same-GPU point lies on or below it.
  function buildTebFrontierDatasets(byGpu, xKey, yKey) {
    if (!TEB_COST_X.has(xKey)) return [];
    return [...byGpu.entries()]
      .sort((a, b) => String(a[0]).localeCompare(String(b[0])))
      .map(([g, all]) => {
        const pts = all.filter(p => !runDimNonGpu(p.r));
        const frontier = pts.filter(p => !pts.some(q =>
          (q.x <= p.x && q.y >= p.y) && (q.x < p.x || q.y > p.y)));
        frontier.sort((a, b) => a.x - b.x || a.y - b.y);
        const color = dimC(GPU_FRONTIER_COLORS[g] || colorFor(`frontier:${g}`),
                           dimmedGpu(g));
        return {
          label: `frontier: ${g}`,
          data: frontier.map(p => ({ x: p.x, y: p.y, r: p.r })),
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
  function renderScatter() {
    const xKey = document.getElementById("tebSpX").value;
    const yKey = document.getElementById("tebSpY").value;
    const rows = viewRuns().filter(r =>
      repVal(r, xKey) != null && repVal(r, yKey) != null);
    const byGpu = new Map();
    for (const r of rows) {
      const g = gpuOf(r) || "(none)";
      if (!byGpu.has(g)) byGpu.set(g, []);
      byGpu.get(g).push({ x: repVal(r, xKey), y: repVal(r, yKey), r });
    }
    const datasets = [];
    for (const [g, pts] of byGpu) {
      // colorFor('other') lands within a few degrees of colorFor('rtx5090'),
      // making the two groups indistinguishable — fall back to a fixed
      // distinct color for the "other" bucket (colorFor is used unchanged
      // everywhere else).
      const c = g === "other" ? "#e5c07b" : colorFor(g);
      const cols = pts.map(p => dimC(c, runDim(p.r)));
      datasets.push({
        label: g, data: pts,
        backgroundColor: cols, borderColor: cols, pointRadius: 6, pointHoverRadius: 8,
      });
    }
    datasets.push(...buildTebFrontierDatasets(byGpu, xKey, yKey));
    document.getElementById("tebSpStatus").textContent = `${rows.length} points`
      + hlSuffix(rows.filter(r => !runDim(r)).length);
    const ctx = document.getElementById("tebChartScatter").getContext("2d");
    if (charts.scatter) charts.scatter.destroy();
    charts.scatter = new Chart(ctx, {
      type: "scatter",
      data: { datasets },
      options: {
        maintainAspectRatio: false,
        plugins: {
          legend: { labels: { color: "#9aa3b2" } },
          tooltip: { callbacks: {
            label: (c) => {
              const r = c.raw.r;
              return `${shortModel(r)}  (${xKey}=${fmtNum(c.parsed.x, 1)}, ${yKey}=${fmtNum(c.parsed.y, 1)})`;
            }
          }}
        },
        scales: {
          x: { ticks: { color: "#9aa3b2" }, grid: { color: "#262b36" },
               title: { display: true, text: xKey, color: "#9aa3b2" } },
          y: { ticks: { color: "#9aa3b2" }, grid: { color: "#262b36" },
               title: { display: true, text: yKey, color: "#9aa3b2" } }
        }
      }
    });
  }

  // ---------- wiring ----------
  function wireListeners() {
    document.getElementById("tebLbFilter").addEventListener("input", applyLb);
    ["tebScFilter", "tebScStatusFilter", "tebScHideClean"]
      .forEach(id => document.getElementById(id).addEventListener("input", renderScenarios));
    ["tebSpX", "tebSpY"].forEach(id =>
      document.getElementById(id).addEventListener("change", renderScatter));
  }

  async function load() {
    if (loaded || loadStarted) return;
    loadStarted = true;
    try {
      MANIFEST = await loadDashboardJson(MANIFEST_URL);
      RUNS = (MANIFEST.runs || [])
        .slice().sort((a, b) => (b.ts || "").localeCompare(a.ts || ""));
      renderKpis();
      wireListeners();
      applyLb();
      renderScenarios();
      renderCategories();
      loaded = true;
      // runs add GPU options not present in the other data sources
      populateGpuFilter();
      populateGpuHighlight();
    } catch (e) {
      loadStarted = false;
      const cur = errorsEl.textContent;
      errorsEl.textContent = (cur ? cur + "\n" : "") +
        `tool-eval-bench: ${e.message || e}`;
    }
  }

  function onTabActivated(tabId) {
    currentTab = tabId;
    load().then(() => {
      if (!loaded) return;
      // the scatter canvas only renders while its tab is visible
      if (tabId === "teb-scatter") renderScatter();
    });
  }

  // Re-render after a global GPU/quant/text filter change.
  function refresh() {
    if (!loaded) return;
    renderKpis();
    applyLb();
    renderScenarios();
    renderCategories();
    if (currentTab === "teb-scatter") renderScatter();
  }

  return { onTabActivated, load, refresh, getRuns: () => RUNS, gpus: () => RUNS.map(gpuOf) };
})();
