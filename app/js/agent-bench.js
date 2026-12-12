// Agent-bench scoreboards: per-run KPIs, ledgers, timelines, scatter.
//
// Lazily loads _agent-bench-scoreboards/manifest.json on the first ab-* tab.

// AGENT BENCH SCOREBOARDS
// Panel module; uses the helpers core.js defines (it must load first).
// Lazily loads _agent-bench-scoreboards/manifest.json
// on first visit to an "ab-*" tab and renders into the panels above.
// ====================================================================
window.AgentBench = (function () {
  const MANIFEST_URL = "_agent-bench-scoreboards/manifest.json";
  const RUN_BASE     = "_agent-bench-scoreboards/";
  let MANIFEST = null;
  let RUNS = [];
  let loaded = false;
  let loadStarted = false;
  let charts = { bars: null, timeline: null, scatter: null };

  // Runs visible under the current global graphics-card filter.
  // For agent-bench the host field is the GPU (rtx5090 / gfx1151 / …).
  function viewRuns() {
    return RUNS.filter(r =>
      gpuMatches(gpuFromHost(r.host)) && bitsMatch(bitsFromName(r.model))
      && textMatches(r.model, r.host));
  }
  // Runs that fall outside the highlight selection (among the filtered
  // ones) are faded instead of hidden.
  const runDim = (r) =>
    dimmed(gpuFromHost(r.host), bitsFromName(r.model), r.model, r.host);

  // ---- formatting helpers (separate from outer colorFor to avoid shadowing) ----
  function fmtNum(v, digits = 2) {
    if (v === null || v === undefined || Number.isNaN(v)) return "—";
    if (typeof v !== "number") return String(v);
    return v.toFixed(digits);
  }
  function rateBadge(v) {
    if (v === null || v === undefined || Number.isNaN(v)) return "—";
    const pct = (v * 100).toFixed(0) + "%";
    let cls = "zero";
    if (v >= 0.9) cls = "good";
    else if (v >= 0.5) cls = "warn";
    else if (v > 0)    cls = "bad";
    return `<span class="badge ${cls}">${pct}</span>`;
  }
  function hostPill(host) {
    if (!host) return "";
    return `<span class="pill host-${host}">${host}</span>`;
  }
  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, c => (
      { "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" }[c]
    ));
  }
  function errCell(errs) {
    if (!errs || !errs.length) return "—";
    const counts = new Map();
    for (const e of errs) counts.set(e, (counts.get(e) ?? 0) + 1);
    const summary = `${errs.length} error${errs.length === 1 ? "" : "s"}`;
    const items = [...counts.entries()]
      .map(([e, n]) => `<li>${n > 1 ? `<b>×${n}</b> ` : ""}${escapeHtml(e)}</li>`)
      .join("");
    return `<details class="errcell"><summary>${summary}</summary><ul>${items}</ul></details>`;
  }

  function populateHostSelectors() {
    const hosts = [...new Set(RUNS.map(r => r.host).filter(Boolean))].sort();
    ["abLbHost", "abBarHost", "abTlHost"].forEach(id => {
      const sel = document.getElementById(id);
      // wipe everything except the "all" option
      for (let i = sel.options.length - 1; i >= 1; i--) sel.remove(i);
      for (const h of hosts) {
        const opt = document.createElement("option");
        opt.value = h; opt.textContent = h;
        sel.appendChild(opt);
      }
    });
  }

  function renderKpis() {
    const view = viewRuns().filter(r => !runDim(r)); // KPIs count matches only
    const total = view.length;
    const withData = view.filter(r => r.schema !== "empty").length;
    const models = new Set(view.map(r => `${r.host}:${r.model}`)).size;
    const successful = view.filter(r => (r.final_success_rate ?? 0) > 0).length;
    const perfect    = view.filter(r => (r.final_success_rate ?? 0) >= 1).length;
    const generated  = MANIFEST.generated_at || "—";
    const kpis = [
      ["runs",              total],
      ["host:model combos", models],
      ["runs with data",    withData],
      ["any success",       successful],
      ["100% success",      perfect],
      ["manifest built",    generated],
    ];
    document.getElementById("abKpis").innerHTML = kpis.map(([k, v]) =>
      `<div class="kpi"><div class="label">${k}</div><div class="value">${v}</div></div>`
    ).join("");
  }

  // ---------- LEADERBOARD ----------
  const LB_COLS = [
    { key: "ts",    label: "when",  render: r => r.ts ? r.ts.replace("T", " ") : r.run },
    { key: "host",  label: "host",  render: r => hostPill(r.host) },
    { key: "model", label: "model", render: r => escapeHtml(r.model) },
    { key: "final_success_rate",   label: "final%", num: true, render: r => rateBadge(r.final_success_rate) },
    { key: "json_valid_rate",      label: "json%",  num: true, render: r => rateBadge(r.json_valid_rate) },
    { key: "tool_name_ok_rate",    label: "tool%",  num: true, render: r => rateBadge(r.tool_name_ok_rate) },
    { key: "math_conversion_rate", label: "math%",  num: true, render: r => rateBadge(r.math_conversion_rate) },
    { key: "turn_1_tps",           label: "t1 tps", num: true, render: r => fmtNum(r.turn_1_tps, 1) },
    { key: "turn_2_tps",           label: "t2 tps", num: true, render: r => fmtNum(r.turn_2_tps, 1) },
    { key: "runs_n",               label: "n",      num: true, render: r => r.runs_n ?? "—" },
    { key: "error_count",          label: "errs",   num: true, render: r => r.error_count ?? 0 },
    { key: "_errors",              label: "details", sortable: false, render: r => errCell(r.errors) },
    { key: "schema",               label: "schema", render: r => `<span class="pill">${r.schema}</span>` },
  ];
  let lbSort = { col: "ts", dir: "desc" };
  function sortVal(r, key) {
    const v = r[key];
    if (v === null || v === undefined) return key === "ts" ? "" : -Infinity;
    return v;
  }
  function applyLb() {
    const host    = document.getElementById("abLbHost").value;
    const filter  = document.getElementById("abLbFilter").value.trim().toLowerCase();
    const minRuns = Number(document.getElementById("abLbMinRuns").value) || 0;
    const hideErr   = document.getElementById("abLbHideErrored").checked;
    const hideEmpty = document.getElementById("abLbHideEmpty").checked;
    let rows = viewRuns();
    if (host) rows = rows.filter(r => r.host === host);
    if (filter) rows = rows.filter(r =>
      (r.model + " " + r.host + " " + r.run).toLowerCase().includes(filter));
    if (minRuns > 0)  rows = rows.filter(r => (r.runs_n ?? 0) >= minRuns);
    if (hideEmpty)    rows = rows.filter(r => r.schema !== "empty");
    if (hideErr)      rows = rows.filter(r =>
      !(r.schema !== "empty" && (r.runs_n ?? 0) > 0 &&
        (r.error_count ?? 0) >= (r.runs_n ?? 0)));
    rows.sort((a, b) => {
      const av = sortVal(a, lbSort.col), bv = sortVal(b, lbSort.col);
      if (av < bv) return lbSort.dir === "asc" ? -1 : 1;
      if (av > bv) return lbSort.dir === "asc" ?  1 : -1;
      return 0;
    });
    const head = "<thead><tr>" + LB_COLS.map(c => {
      const sortCls = lbSort.col === c.key ? (lbSort.dir === "asc" ? "sort-asc" : "sort-desc") : "";
      return `<th class="${sortCls}" data-col="${c.key}">${c.label}</th>`;
    }).join("") + "</tr></thead>";
    const body = "<tbody>" + rows.map(r =>
      `<tr class="${runDim(r) ? "dim" : ""}">` + LB_COLS.map(c =>
        `<td class="${c.num ? "num" : ""}">${c.render(r)}</td>`).join("") + "</tr>"
    ).join("") + "</tbody>";
    document.getElementById("abTblLb").innerHTML = head + body;
    document.getElementById("abLbStatus").textContent =
      `${rows.length} / ${viewRuns().length} rows`
      + hlSuffix(rows.filter(r => !runDim(r)).length);
    document.querySelectorAll("#abTblLb thead th").forEach(th => {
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

  // ---------- BEST PER MODEL ----------
  const BM_COLS = [
    { key: "host",  label: "host",  render: r => hostPill(r.host) },
    { key: "model", label: "model", render: r => escapeHtml(r.model) },
    { key: "metric", label: "metric value", num: true, render: r => {
        const m = document.getElementById("abBmMetric").value;
        return m.endsWith("_rate") ? rateBadge(r[m]) : fmtNum(r[m], 1);
      } },
    { key: "final_success_rate",   label: "final%", num: true, render: r => rateBadge(r.final_success_rate) },
    { key: "json_valid_rate",      label: "json%",  num: true, render: r => rateBadge(r.json_valid_rate) },
    { key: "tool_name_ok_rate",    label: "tool%",  num: true, render: r => rateBadge(r.tool_name_ok_rate) },
    { key: "math_conversion_rate", label: "math%",  num: true, render: r => rateBadge(r.math_conversion_rate) },
    { key: "turn_1_tps",           label: "t1 tps", num: true, render: r => fmtNum(r.turn_1_tps, 1) },
    { key: "turn_2_tps",           label: "t2 tps", num: true, render: r => fmtNum(r.turn_2_tps, 1) },
    { key: "runs_n",               label: "n",      num: true, render: r => r.runs_n ?? "—" },
    { key: "ts",                   label: "when",   render: r => r.ts ? r.ts.replace("T", " ") : r.run },
  ];
  function bestPerModel(metric) {
    const groups = new Map();
    for (const r of viewRuns()) {
      if (r.schema === "empty") continue;
      const key = `${r.host}::${r.model}`;
      const v = r[metric];
      if (v === null || v === undefined) continue;
      const cur = groups.get(key);
      if (!cur || v > cur[metric] ||
          (v === cur[metric] && (r.ts || "") > (cur.ts || ""))) {
        groups.set(key, r);
      }
    }
    return [...groups.values()];
  }
  function applyBm() {
    const metric = document.getElementById("abBmMetric").value;
    const rows = bestPerModel(metric)
      .sort((a, b) => (b[metric] ?? -Infinity) - (a[metric] ?? -Infinity));
    const head = "<thead><tr>" + BM_COLS.map(c => `<th>${c.label}</th>`).join("") + "</tr></thead>";
    const body = "<tbody>" + rows.map(r =>
      `<tr class="${runDim(r) ? "dim" : ""}">` + BM_COLS.map(c =>
        `<td class="${c.num ? "num" : ""}">${c.render(r)}</td>`).join("") + "</tr>"
    ).join("") + "</tbody>";
    document.getElementById("abTblBm").innerHTML = head + body;
    document.getElementById("abBmStatus").textContent = `${rows.length} models`;
  }

  // ---------- METRIC BARS ----------
  function aggregatePerModel(metric, mode) {
    const groups = new Map();
    for (const r of viewRuns()) {
      if (r.schema === "empty") continue;
      const v = r[metric];
      if (v === null || v === undefined) continue;
      const key = `${r.host}::${r.model}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(r);
    }
    const out = [];
    for (const [key, runs] of groups) {
      const [host, model] = key.split("::");
      let row;
      const dim = runs.every(runDim);
      if (mode === "latest") {
        row = runs.slice().sort((a, b) => (a.ts || "").localeCompare(b.ts || "")).pop();
        out.push({ host, model, dim, value: row[metric], representative: row });
      } else if (mode === "mean") {
        const vals = runs.map(r => r[metric]).filter(v => v !== null && v !== undefined);
        const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
        out.push({ host, model, dim, value: mean, n: vals.length });
      } else { // best
        row = runs.slice().sort((a, b) => (b[metric] ?? -Infinity) - (a[metric] ?? -Infinity))[0];
        out.push({ host, model, dim, value: row[metric], representative: row });
      }
    }
    return out;
  }
  function renderBars() {
    const metric = document.getElementById("abBarMetric").value;
    const agg    = document.getElementById("abBarAgg").value;
    const sort   = document.getElementById("abBarSort").value;
    const host   = document.getElementById("abBarHost").value;
    let rows = aggregatePerModel(metric, agg);
    if (host) rows = rows.filter(r => r.host === host);
    if (sort === "value-desc") rows.sort((a, b) => b.value - a.value);
    else if (sort === "value-asc")  rows.sort((a, b) => a.value - b.value);
    else rows.sort((a, b) => (a.host + a.model).localeCompare(b.host + b.model));

    document.getElementById("abBarStatus").textContent = `${rows.length} models · ${agg}`
      + hlSuffix(rows.filter(r => !r.dim).length);
    const labels = rows.map(r => `${r.host}:${r.model}`);
    const values = rows.map(r => r.value);
    const colors = rows.map(r => dimC(colorFor(`${r.host}:${r.model}`), r.dim));
    const ctx = document.getElementById("abChartBars").getContext("2d");
    if (charts.bars) charts.bars.destroy();
    const isRate = metric.endsWith("_rate");
    charts.bars = new Chart(ctx, {
      type: "bar",
      data: { labels, datasets: [{
        label: metric, data: values, backgroundColor: colors, borderColor: colors,
      }]},
      options: {
        indexAxis: "y",
        maintainAspectRatio: false,
        plugins: {
          legend: { display: false },
          tooltip: { callbacks: {
            label: (c) => `${c.parsed.x.toFixed(isRate ? 3 : 2)}${isRate ? "" : " tps"}`
          }}
        },
        scales: {
          x: {
            min: 0, max: isRate ? 1 : undefined,
            ticks: { color: "#9aa3b2",
              callback: v => isRate ? (v * 100).toFixed(0) + "%" : v },
            grid:  { color: "#262b36" },
            title: { display: true, text: metric, color: "#9aa3b2" }
          },
          y: { ticks: { color: "#e6e6e6", autoSkip: false }, grid: { color: "#262b36" } }
        }
      }
    });
  }

  // ---------- TIMELINE ----------
  function renderTimeline() {
    const metric = document.getElementById("abTlMetric").value;
    const group  = document.getElementById("abTlGroup").value;
    const host   = document.getElementById("abTlHost").value;
    const rows = viewRuns().filter(r => r.schema !== "empty"
      && r[metric] !== null && r[metric] !== undefined
      && (!host || r.host === host));
    const grouped = new Map();
    for (const r of rows) {
      const key = group === "model" ? r.model
                : group === "host"  ? r.host
                                    : `${r.host}:${r.model}`;
      if (!grouped.has(key)) grouped.set(key, []);
      grouped.get(key).push({
        x: r.ts ? new Date(r.ts).valueOf() : null,
        xLabel: r.ts, y: r[metric], r,
      });
    }
    const datasets = [];
    for (const [key, pts] of grouped) {
      pts.sort((a, b) => (a.x ?? 0) - (b.x ?? 0));
      const c = dimC(colorFor(key), pts.every(p => runDim(p.r)));
      datasets.push({
        label: key, data: pts, borderColor: c, backgroundColor: c,
        fill: false, tension: 0.2, pointRadius: 3, pointHoverRadius: 5,
        spanGaps: true,
      });
    }
    datasets.sort((a, b) => a.label.localeCompare(b.label));
    document.getElementById("abTlStatus").textContent =
      `${rows.length} points · ${datasets.length} series`;
    const isRate = metric.endsWith("_rate");
    const ctx = document.getElementById("abChartTimeline").getContext("2d");
    if (charts.timeline) charts.timeline.destroy();
    charts.timeline = new Chart(ctx, {
      type: "line",
      data: { datasets },
      options: {
        maintainAspectRatio: false,
        plugins: {
          legend: { labels: { color: "#9aa3b2", boxWidth: 12 } },
          tooltip: { callbacks: {
            title: (items) => items[0].raw.xLabel
              ? items[0].raw.xLabel.replace("T", " ") : "",
            label: (c) => {
              const r = c.raw.r;
              const v = c.parsed.y;
              return `${c.dataset.label}: ${isRate ? (v*100).toFixed(0)+"%" : v.toFixed(2)} ` +
                     `(${r.host}, ${r.run})`;
            }
          }}
        },
        scales: {
          x: { type: "time",
               time: { tooltipFormat: "yyyy-MM-dd HH:mm",
                       displayFormats: { day: "MMM d" } },
               ticks: { color: "#9aa3b2" }, grid: { color: "#262b36" } },
          y: {
            min: 0, max: isRate ? 1 : undefined,
            ticks: { color: "#9aa3b2",
              callback: v => isRate ? (v*100).toFixed(0)+"%" : v },
            grid: { color: "#262b36" },
            title: { display: true, text: metric, color: "#9aa3b2" }
          }
        }
      }
    });
  }

  // ---------- SCATTER ----------
  function pickAggForScatter(metric, mode) {
    if (mode === "all") {
      return viewRuns().filter(r => r.schema !== "empty"
        && r[metric] !== null && r[metric] !== undefined);
    }
    return aggregatePerModel(metric, mode).map(r => r.representative).filter(Boolean);
  }
  function renderScatter() {
    const xKey = document.getElementById("abScX").value;
    const yKey = document.getElementById("abScY").value;
    const mode = document.getElementById("abScAgg").value;
    const rows = pickAggForScatter(yKey, mode).filter(r =>
      r[xKey] !== null && r[xKey] !== undefined &&
      r[yKey] !== null && r[yKey] !== undefined);
    const byHost = new Map();
    for (const r of rows) {
      if (!byHost.has(r.host)) byHost.set(r.host, []);
      byHost.get(r.host).push({ x: r[xKey], y: r[yKey], r });
    }
    const datasets = [];
    for (const [host, pts] of byHost) {
      const c = colorFor(host || "(none)");
      // per-point colors so single runs outside the filter grey out too
      const cols = pts.map(p => dimC(c, runDim(p.r)));
      datasets.push({
        label: host || "(no host)", data: pts,
        backgroundColor: cols, borderColor: cols, pointRadius: 5, pointHoverRadius: 7,
      });
    }
    document.getElementById("abScStatus").textContent = `${rows.length} points`;
    const xRate = xKey.endsWith("_rate");
    const yRate = yKey.endsWith("_rate");
    const ctx = document.getElementById("abChartScatter").getContext("2d");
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
              const fx = xRate ? (c.parsed.x*100).toFixed(0)+"%" : c.parsed.x.toFixed(2);
              const fy = yRate ? (c.parsed.y*100).toFixed(0)+"%" : c.parsed.y.toFixed(2);
              return `${r.host}:${r.model}  (${xKey}=${fx}, ${yKey}=${fy})`;
            }
          }}
        },
        scales: {
          x: { min: 0, max: xRate ? 1 : undefined,
               ticks: { color: "#9aa3b2",
                 callback: v => xRate ? (v*100).toFixed(0)+"%" : v },
               grid: { color: "#262b36" },
               title: { display: true, text: xKey, color: "#9aa3b2" } },
          y: { min: 0, max: yRate ? 1 : undefined,
               ticks: { color: "#9aa3b2",
                 callback: v => yRate ? (v*100).toFixed(0)+"%" : v },
               grid: { color: "#262b36" },
               title: { display: true, text: yKey, color: "#9aa3b2" } }
        }
      }
    });
  }

  // ---------- RAW RUNS ----------
  const RAW_COLS = [
    { label: "run",    render: r => `<a href="${RUN_BASE}${r.run}/scoreboard.txt">${r.run}</a>` },
    { label: "host",   render: r => hostPill(r.host) },
    { label: "model",  render: r => escapeHtml(r.model) },
    { label: "schema", render: r => `<span class="pill">${r.schema}</span>` },
    { label: "n",      num: true, render: r => r.runs_n ?? "—" },
    { label: "final",  num: true, render: r => rateBadge(r.final_success_rate) },
    { label: "json",   num: true, render: r => rateBadge(r.json_valid_rate) },
    { label: "tool",   num: true, render: r => rateBadge(r.tool_name_ok_rate) },
    { label: "math",   num: true, render: r => rateBadge(r.math_conversion_rate) },
    { label: "t1 tps", num: true, render: r => fmtNum(r.turn_1_tps, 1) },
    { label: "t2 tps", num: true, render: r => fmtNum(r.turn_2_tps, 1) },
    { label: "errors", render: r => errCell(r.errors) },
  ];
  function applyRaw() {
    const f = document.getElementById("abRawFilter").value.trim().toLowerCase();
    const rows = viewRuns().filter(r => !f ||
      (r.run + " " + r.host + " " + r.model).toLowerCase().includes(f))
      .slice().sort((a, b) => (a.ts || "").localeCompare(b.ts || "")).reverse();
    const head = "<thead><tr>" + RAW_COLS.map(c => `<th>${c.label}</th>`).join("") + "</tr></thead>";
    const body = "<tbody>" + rows.map(r =>
      `<tr class="${runDim(r) ? "dim" : ""}">` + RAW_COLS.map(c =>
        `<td class="${c.num ? "num" : ""}">${c.render(r)}</td>`).join("") + "</tr>"
    ).join("") + "</tbody>";
    document.getElementById("abTblRaw").innerHTML = head + body;
    document.getElementById("abRawStatus").textContent = `${rows.length} / ${viewRuns().length} rows`;
  }

  // ---------- bootstrap on demand ----------
  function wireListeners() {
    ["abLbHost", "abLbFilter", "abLbMinRuns", "abLbHideErrored", "abLbHideEmpty"]
      .forEach(id => document.getElementById(id).addEventListener("input", applyLb));
    document.getElementById("abBmMetric").addEventListener("change", applyBm);
    ["abBarMetric", "abBarAgg", "abBarSort", "abBarHost"]
      .forEach(id => document.getElementById(id).addEventListener("change", renderBars));
    ["abTlMetric", "abTlGroup", "abTlHost"]
      .forEach(id => document.getElementById(id).addEventListener("change", renderTimeline));
    ["abScX", "abScY", "abScAgg"]
      .forEach(id => document.getElementById(id).addEventListener("change", renderScatter));
    document.getElementById("abRawFilter").addEventListener("input", applyRaw);
  }

  async function load() {
    if (loaded || loadStarted) return;
    loadStarted = true;
    try {
      MANIFEST = await loadDashboardJson(MANIFEST_URL);
      RUNS = (MANIFEST.runs || [])
        .slice().sort((a, b) => (b.ts || "").localeCompare(a.ts || ""));
      renderKpis();
      populateHostSelectors();
      wireListeners();
      applyLb();
      applyBm();
      applyRaw();
      loaded = true;
      // hosts add GPU options not present in the other data sources
      populateGpuFilter();
      populateGpuHighlight();
    } catch (e) {
      loadStarted = false;
      const cur = errorsEl.textContent;
      errorsEl.textContent = (cur ? cur + "\n" : "") +
        `agent-bench: ${e.message || e}`;
    }
  }

  let currentTab = null;
  function onTabActivated(tabId) {
    currentTab = tabId;
    load().then(() => {
      if (!loaded) return;
      // Charts must render only when their canvas is visible.
      if (tabId === "ab-bars")     renderBars();
      if (tabId === "ab-timeline") renderTimeline();
      if (tabId === "ab-scatter")  renderScatter();
    });
  }

  // Re-render after the global graphics-card filter changes.
  function refresh() {
    if (!loaded) return;
    renderKpis();
    applyLb();
    applyBm();
    applyRaw();
    // canvas charts only render while their tab is visible
    if (currentTab === "ab-bars")     renderBars();
    if (currentTab === "ab-timeline") renderTimeline();
    if (currentTab === "ab-scatter")  renderScatter();
  }

  return { onTabActivated, load, refresh, getRuns: () => RUNS };
})();
