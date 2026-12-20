// llmprobe native reports: phases, scatter, per-run detail.
//
// Lazily loads _llmprobe-scoreboards/manifest.json.gz on the first llmp-* tab.

// LLMPROBE — native JSON reports, loaded only on first tab visit.
// Manifest: python3 ../scripts/generate-llmprobe-manifest.py
// No headline blending, text scraping, or fabricated zero measurements.
// ====================================================================
window.LlmProbe = (function () {
  const URL = "_llmprobe-scoreboards/manifest.json.gz";
  const PHASES = ["coverage", "conformance", "capability", "agentic", "fidelity", "performance"];
  let manifest = null, runs = [], loaded = false, loading = null, selected = null;
  let sort = { key: "ts", dir: "desc" };
  let scatter = null;
  const el = id => document.getElementById(id);
  const finite = value => typeof value === "number" && Number.isFinite(value);
  const fmt = (value, digits = 1) => finite(value) ? value.toLocaleString(undefined,
    { maximumFractionDigits: digits }) : "—";
  const pct = value => finite(value) ? `${fmt(value)}%` : "unmeasured";
  const alias = r => r.meta?.run_name || r.folder || r.model;
  const names = r => [r.model, r.folder, alias(r), r.host];
  // Deliberately wider than core's gpuFromDataset: llmprobe records also record
  // the target host, which can be the only GPU marker for a generic model id.
  const gpuOf = r => [gpuFromModel(r.model), gpuFromModel(r.folder),
    gpuFromModel(alias(r)), gpuFromHost(r.host)].find(g => g !== "other") || "other";
  const bitsOf = r => bitsFromName(r.model) ?? bitsFromName(alias(r)) ?? bitsFromName(r.folder);
  const runDim = r => dimmed(gpuOf(r), bitsOf(r), r.ts || r.run, ...names(r));
  const phase = (r, name) => r.report.run?.phases?.[name] || {};
  const card = (r, name) => r.report[name === "performance" ? "bench" : name];
  const denominators = {
    conformance: c => c.total, capability: c => c.categories?.reduce((n, x) => n + x.total, 0),
    agentic: c => c.total, fidelity: c => c.slices?.some(s => s.measured) ? c.items : 0,
  };
  // Unknown phase scope does not promote a stored numeric value to a measurement.
  function score(r, name) {
    const c = card(r, name), state = phase(r, name).status;
    return c && ["measured", "partial", "interrupted"].includes(state)
      && denominators[name](c) > 0 && finite(c.pct) ? c.pct : null;
  }
  function measurement(r, name, value, display) {
    const p = phase(r, name), c = card(r, name);
    let text;
    if (!c) text = "absent";
    else if (!["measured", "partial", "interrupted"].includes(p.status)) text = p.status || "scope unknown";
    else if (!finite(value)) text = "unmeasured";
    else text = display(value);
    const notes = [];
    if (["partial", "interrupted"].includes(p.status)) notes.push(p.status);
    if (!r.rankable) notes.push("not ranked");
    if (notes.length) text += ` · ${notes.join(" / ")}`;
    return `<span title="${esc(p.reason || p.status || "phase status not recorded")}">${esc(text)}</span>`;
  }
  const scoreCell = (r, name) => measurement(r, name, score(r, name), pct);
  function coverageValue(r, tier) {
    if (!["measured", "partial", "interrupted"].includes(phase(r, "coverage").status)) return null;
    const t = r.report.coverage.byTier.find(x => x.tier === tier);
    return t?.total > 0 ? t.pct : null;
  }
  function coverageCell(r, tier) {
    const t = r.report.coverage.byTier.find(x => x.tier === tier);
    return measurement(r, "coverage", coverageValue(r, tier), v =>
      `${pct(v)} (${t.supported}/${t.total})${t.unprobed?.length ? " · not probed: " + t.unprobed.length : ""}`);
  }
  const perfValue = (r, key) => {
    const state = phase(r, "performance").status;
    return ["measured", "partial", "interrupted"].includes(state)
      ? r.report.bench?.[key]?.median ?? null : null;
  };
  const totalTokens = r => finite(r.report.usage?.inputTokens) && finite(r.report.usage?.outputTokens)
    ? r.report.usage.inputTokens + r.report.usage.outputTokens : null;
  const statusCell = r => `<span class="badge ${r.complete ? "good" : "warn"}">${esc(r.status)}</span>`;
  const COLUMNS = [
    // The generator emits UTC ISO timestamps with zero or six fractional digits.
    // Pad before string sorting so whole seconds precede their fractional runs.
    { key: "ts", label: "when", value: r => r.ts ? r.ts.replace(/(?:\.(\d+))?Z$/,
        (_, fraction) => "." + (fraction || "").padEnd(6, "0") + "Z") : null,
      render: r => esc(r.ts || r.run) },
    { key: "model", label: "model / alias", value: alias, render: r =>
      `<span title="${esc(r.model)}">${esc(alias(r))}</span>` },
    { key: "gpu", label: "GPU / host", value: gpuOf, render: r => esc(`${gpuOf(r)} / ${r.host || "unknown"}`) },
    { key: "status", label: "status", value: r => r.status, render: statusCell },
    { key: "depth", label: "depth / mode", value: r => `${r.depth || ""} ${r.mode || ""}`,
      render: r => esc(`${r.depth || "unknown"} / ${r.mode || "unknown"}`) },
    { key: "scope", label: "comparison scope", value: r => r.rankable ? 1 : 0,
      render: r => `<span title="${esc((r.completion_reasons || []).join("; "))}">${r.rankable ? "comparable probe" : "not ranked"}</span>` },
    ...["conformance", "capability", "agentic", "fidelity"].map(name => ({
      key: name, label: name + " %", num: true, scored: true,
      value: r => score(r, name), render: r => scoreCell(r, name),
    })),
    ...["core", "extended", "frontier"].map(tier => ({
      key: tier, label: "coverage " + tier, num: true, scored: true,
      value: r => coverageValue(r, tier), render: r => coverageCell(r, tier),
    })),
    ...[["decodeTokPerSec", "decode tok/s"], ["prefillTokPerSec", "prefill tok/s"], ["ttftMs", "TTFT ms"]]
      .map(([key, label]) => ({ key, label, num: true, scored: true, perf: true,
        value: r => perfValue(r, key), render: r => measurement(r, "performance", perfValue(r, key), fmt) })),
    { key: "input", label: "input tokens", num: true, value: r => r.report.usage?.inputTokens,
      render: r => fmt(r.report.usage?.inputTokens, 0) },
    { key: "output", label: "output tokens", num: true, value: r => r.report.usage?.outputTokens,
      render: r => fmt(r.report.usage?.outputTokens, 0) },
    { key: "tokens", label: "total tokens", num: true, value: totalTokens, render: r => fmt(totalTokens(r), 0) },
    { key: "duration", label: "duration s", num: true, value: r => r.report.durationMs,
      render: r => fmt(r.report.durationMs / 1000) },
    { key: "details", label: "run detail", render: r =>
      `<button class="llmp-button" type="button" data-run="${esc(r.path)}">Inspect run</button>` },
  ];
  const SCATTER_METRICS = COLUMNS.filter(c => c.num).map(c => ({
    key: c.key, label: c.label,
    phase: ["core", "extended", "frontier"].includes(c.key) ? "coverage"
      : c.perf ? "performance" : denominators[c.key] ? c.key : null,
    value: r => {
      const value = c.value(r);
      return finite(value) ? (c.key === "duration" ? value / 1000 : value) : null;
    },
  }));
  for (const id of ["llmpSpX", "llmpSpY"]) {
    el(id).innerHTML = SCATTER_METRICS.map(m => `<option value="${m.key}">${esc(m.label)}</option>`).join("");
  }
  el("llmpSpX").value = "duration";
  el("llmpSpY").value = "capability";
  const viewRuns = () => runs.filter(r =>
    gpuMatches(gpuOf(r)) && bitsMatch(bitsOf(r)) && textMatches(...names(r))
    && dateMatches(r.ts || r.run)
    && (!el("llmpRankable").checked || r.rankable));
  function clearScatter() {
    if (scatter) scatter.destroy();
    scatter = null;
  }
  function renderScatter() {
    // Never size a chart on a hidden canvas, including during manifest loads
    // or global filter changes while another benchmark's tab is active.
    if (!loaded || !el("panel-llmp-scatter").classList.contains("active")) return;
    const x = SCATTER_METRICS.find(m => m.key === el("llmpSpX").value);
    const y = SCATTER_METRICS.find(m => m.key === el("llmpSpY").value);
    const visible = viewRuns(), byGpu = new Map();
    let plotted = 0, highlighted = 0;
    for (const r of visible) {
      const xv = x.value(r), yv = y.value(r);
      if (!finite(xv) || !finite(yv)) continue;
      const gpu = gpuOf(r);
      if (!byGpu.has(gpu)) byGpu.set(gpu, []);
      byGpu.get(gpu).push({ x: xv, y: yv, r });
      plotted++;
      if (!runDim(r)) highlighted++;
    }
    el("llmpSpStatus").textContent = `${plotted} / ${visible.length} filtered runs plotted · ${visible.length - plotted} missing an axis measurement`
      + hlSuffix(highlighted);
    el("llmpSpMessage").textContent = !runs.length
      ? "No llmprobe reports indexed yet. Run llmprobe and generate its manifest first."
      : !visible.length ? "No runs match the current filters. Check the global filters and comparable-scope selection."
      : !plotted ? "No runs have measurements for both axes. Select different metrics. Performance is optional and is absent from standard runs."
      : "Click a point to open Results & details for that run. Limited scopes remain visible unless the comparable-scope filter is checked.";
    clearScatter();
    if (typeof Chart !== "function") {
      el("llmpSpMessage").textContent = "Chart.js is unavailable. Reload the page with access to the chart library. Results & details remains available.";
      return;
    }
    const datasets = [...byGpu.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([gpu, points]) => {
      const color = gpu === "other" ? "#e5c07b" : colorFor(gpu);
      const colors = points.map(p => dimC(color, runDim(p.r)));
      return { label: gpu, data: points, backgroundColor: colors, borderColor: colors,
        pointStyle: points.map(p => p.r.rankable ? "circle" : "triangle"), pointRadius: 6, pointHoverRadius: 9 };
    });
    scatter = new Chart(el("llmpChartScatter").getContext("2d"), {
      type: "scatter", data: { datasets },
      options: {
        maintainAspectRatio: false,
        interaction: { mode: "nearest", axis: "xy", intersect: true },
        onClick: (_event, points) => {
          if (!points.length) return;
          const point = datasets[points[0].datasetIndex]?.data[points[0].index];
          if (point) { selected = point.r.path; selectTab("llmp-results"); }
        },
        plugins: {
          legend: { labels: { color: "#9aa3b2" } },
          tooltip: { callbacks: {
            label: c => {
              const { r, x: xv, y: yv } = c.raw;
              return [alias(r), `${x.label}: ${fmt(xv, 2)}`, `${y.label}: ${fmt(yv, 2)}`,
                `${r.ts || r.run} · ${r.depth || "unknown depth"} / ${r.mode || "unknown mode"} · ${r.status}`,
                r.rankable ? "Comparable probe scope" : "Limited or unknown scope",
                ...[...new Set([x.phase, y.phase].filter(Boolean))].map(name => {
                  const p = phase(r, name);
                  return `${name}: ${p.status || "unknown"}${p.reason ? " · " + p.reason : ""}`;
                })];
            },
          } },
        },
        scales: Object.fromEntries([["x", x], ["y", y]].map(([axis, metric]) => [axis, {
          type: "linear", ticks: { color: "#9aa3b2" }, grid: { color: "#262b36" },
          title: { display: true, text: metric.label, color: "#9aa3b2" },
        }])),
      },
    });
  }
  // Artifact links are root-relative filesystem paths, never server-provided URLs.
  function artifactLink(path, label) {
    if (typeof path !== "string") return "";
    const parts = path.split("/");
    if (parts.length !== 4 || parts[1] !== "llmprobe" ||
        parts.some(p => !p || p === "." || p === ".." || /[\\:\x00-\x1f]/.test(p))) return "";
    return `<a href="./${esc(parts.map(encodeURIComponent).join("/"))}" target="_blank" rel="noopener">${esc(label)}</a>`;
  }
  const links = r => Object.entries(r.artifacts || {}).map(([key, path]) =>
    artifactLink(path, key === "report" ? "Native report JSON" : key === "log" ? "Run log" : "Run metadata")).filter(Boolean).join(" · ");
  const grid = (headers, rows) => `<table class="grid"><thead><tr>${headers.map(h => `<th>${esc(h)}</th>`).join("")}</tr></thead>
    <tbody>${rows.map(row => `<tr>${row.map(c => `<td>${c ?? "—"}</td>`).join("")}</tr>`).join("")}</tbody></table>`;
  const list = items => items?.length ? `<ul>${items.map(x => `<li>${esc(x)}</li>`).join("")}</ul>` : "—";
  const json = value => `<pre>${esc(JSON.stringify(value, null, 2))}</pre>`;
  const section = (title, body, open = false) => `<details${open ? " open" : ""}><summary>${esc(title)}</summary>${body}</details>`;
  const countLabel = c => c ? `${fmt(c.passed, 0)}/${fmt(c.total, 0)}` : "absent";
  function renderDetail(r) {
    const target = el("llmpDetail");
    if (!r) { target.classList.remove("dim"); target.textContent = "No visible run selected."; return; }
    target.classList.toggle("dim", runDim(r));
    const p = r.report, phases = p.run?.phases || {};
    let html = `<h3>${esc(alias(r))} — ${esc(r.ts || r.run)}</h3><p>${links(r)}</p>`;
    html += grid(["status", "scope", "driver return code", "duration", "tokens (input / output)"], [[
      statusCell(r), esc(`${r.depth || "unknown depth"} / ${r.mode || "unknown mode"} · ${r.rankable ? "comparable probe scope" : "not ranked"}`),
      fmt(r.returncode, 0), `${fmt(p.durationMs / 1000)} s`, `${fmt(p.usage?.inputTokens, 0)} / ${fmt(p.usage?.outputTokens, 0)}`,
    ]]);
    if (p.incomplete) html += `<p class="errors">Incomplete: ${esc(p.incomplete)}</p>`;
    if (p.run?.budget) html += `<p>Token budget: ${fmt(p.run.budget.limitTokens, 0)} · exhausted: ${p.run.budget.exhausted ? "yes" : "no"}</p>`;
    if (r.completion_reasons?.length) html += `<p>Completion notes:</p>${list(r.completion_reasons)}`;
    html += section("Phase status and reasons", grid(["phase", "status", "reason"],
      [...PHASES, ...(phases.reasoning ? ["reasoning"] : [])].map(name => [
        esc(name), esc(phases[name]?.status || "unknown"), esc(phases[name]?.reason || "—"),
      ])), true);
    html += section("Run context", json({ host: r.host, model: r.model,
      endpoint: r.meta?.endpoint, llmprobe_version: r.meta?.llmprobe_version,
      target: p.target, machine: p.machine, scope: p.run, metadata: r.meta }));
    html += section("Coverage — denominators include probed items only", grid(
      ["tier", "supported / probed", "%", "missing", "not probed"], p.coverage.byTier.map(t => [
        esc(t.tier), `${t.supported}/${t.total}`, t.total ? pct(t.pct) : "unmeasured", list(t.missing), list(t.unprobed),
      ])) + grid(["item", "tier", "probed", "supported", "detail"], p.coverage.entries.map(x => [
        esc(x.label || x.id), esc(x.tier), x.probed === false ? "no" : x.probed === true ? "yes" : "not recorded",
        x.probed === false ? "unmeasured" : x.supported ? "yes" : "no", esc(x.detail || "—"),
      ])) + `<p>Non-scoring credits:</p>${list(p.coverage.credits.map(x => `${x.label}: ${x.detail || "detected"}`))}`);
    const c = p.conformance;
    html += section(`Conformance — ${countLabel(c)} MUST assertions`,
      `<p>${scoreCell(r, "conformance")}</p>` + grid(["surface", "passed / total", "%"], c.bySurface.map(x => [
        esc(x.surface), `${x.passed}/${x.total}`, x.total ? pct(x.pct) : "unmeasured",
      ])) + grid(["test", "outcome", "reason", "ms", "failed assertions"], c.results.map(x => [
        esc(x.name || x.id), esc(x.outcome), esc(x.reason || "—"), fmt(x.durationMs),
        list(x.failures.map(f => `${f.severity} · ${f.label || f.id}: ${f.message || "failed"}`)),
      ])) + `<p>Inconclusive:</p>${list(c.inconclusive?.map(x => `${x.name || x.id}: ${x.reason || "inconclusive"}`))}
      <p>SHOULD warnings:</p>${list(c.warnings?.map(x => `${x.label || x.id}: ${x.message || "warning"}`))}
      <p>MAY nits:</p>${list(c.nits?.map(x => `${x.label || x.id}: ${x.message || "nit"}`))}`, true);
    const cap = p.capability;
    html += section(`Capability — ${cap.verdict}`, `<p>${scoreCell(r, "capability")}</p>
      <p>Weak categories:</p>${list(cap.weakCategories)}<p>Never measured:</p>${list(cap.unmeasured)}` +
      grid(["category", "passed / total", "%"], cap.categories.map(x => [esc(x.category), `${x.passed}/${x.total}`, x.total ? pct(x.pct) : "unmeasured"])) +
      grid(["eval", "category", "passed / total", "outcome", "failures"], cap.evals.map(x => [
        esc(x.name || x.id), esc(x.category), `${x.passed}/${x.total}`, esc(x.outcome || (x.total ? "measured" : "unmeasured")), list(x.failures),
      ])));
    const a = p.agentic;
    html += section(`Agentic — ${countLabel(a)} tasks`, `<p>${scoreCell(r, "agentic")}</p>` + (a ?
      grid(["task", "result", "steps", "failure / detail", "valid / total calls", "violations"], a.tasks.map(x => [
        esc(x.name || x.id), x.passed ? "pass" : "fail", fmt(x.steps, 0), esc([x.failure, x.detail].filter(Boolean).join(" · ") || "—"),
        x.calls ? `${x.calls.valid}/${x.calls.total}` : "—", list(x.violations?.map(v => `${v.severity} · ${v.rule} · step ${v.step ?? "whole run"}: ${v.detail}`)),
      ])) : "<p>No agentic card in this report; see the phase reason above.</p>"));
    const f = p.fidelity;
    html += section("Fidelity — measured slices only; compare the same model weights", `<p>${scoreCell(r, "fidelity")}</p>` + (f ?
      `<p>${fmt(f.items, 0)} battery items · reasoning caveat: ${f.reasoningCaveat ? "yes" : "no"}</p>` +
      grid(["slice", "score", "weight", "detail / unmeasured reason"], f.slices.map(x => [
        esc(x.label), x.measured ? pct(x.score * 100) : "unmeasured", fmt(x.weight, 2), esc(x.measured ? x.detail : x.unmeasuredReason || x.detail),
      ])) + `<p>Unmeasured slices:</p>${list(f.unmeasured)}<p>First divergence:</p>${f.firstDivergence ? json(f.firstDivergence) : "none reported"}
      <p>Mean top-1 probability: ${fmt(f.measurements?.meanTopProb, 4)} · mean margin: ${fmt(f.measurements?.meanMargin, 4)}</p>` +
      section("Raw battery measurements", json(f.measurements?.items)) : "<p>No fidelity card in this report; see the phase reason above.</p>"));
    html += section("Performance — informational, same-hardware comparisons only", p.bench ? json(p.bench) :
      "<p>No performance card in this report; see the phase reason above.</p>");
    if (p.reasoning) html += section("Reasoning (optional)", json(p.reasoning));
    target.innerHTML = html;
  }
  function render() {
    if (!loaded) return;
    let rows = viewRuns();
    const columns = COLUMNS.filter(c => !c.perf || el("llmpPerf").checked);
    const col = COLUMNS.find(c => c.key === sort.key);
    rows.sort((a, b) => {
      // Score sorting never crowns an interrupted/quick run over a full probe.
      if (col.scored && a.rankable !== b.rankable) return a.rankable ? -1 : 1;
      const av = col.value(a), bv = col.value(b);
      if (av == null || bv == null) return av == null ? (bv == null ? 0 : 1) : -1;
      const cmp = typeof av === "number" ? av - bv : String(av).localeCompare(String(bv));
      return (sort.dir === "asc" ? cmp : -cmp) || a.path.localeCompare(b.path);
    });
    if (!rows.some(r => r.path === selected)) selected = rows[0]?.path || null;
    el("llmpTbl").innerHTML = `<thead><tr>${columns.map(c => {
      const active = sort.key === c.key;
      return `<th${active ? ` class="sort-${sort.dir}" aria-sort="${sort.dir === "asc" ? "ascending" : "descending"}"` : ""}>${c.value ?
        `<button class="llmp-sort" type="button" data-sort="${c.key}">${esc(c.label)}</button>` : esc(c.label)}</th>`;
    }).join("")}</tr></thead><tbody>${rows.map(r => `<tr class="${runDim(r) ? "dim" : ""}" aria-selected="${r.path === selected}">${columns.map(c =>
      `<td${c.num ? ' class="num"' : ""}>${c.render(r)}</td>`).join("")}</tr>`).join("")}</tbody>`;
    el("llmpStatus").textContent = `${rows.length} / ${runs.length} runs · ${rows.filter(r => r.rankable).length} comparable probe scopes`
      + hlSuffix(rows.filter(r => !runDim(r)).length) + ` · manifest ${manifest.generated_at || "date unknown"}`;
    el("llmpMessage").textContent = !runs.length
      ? "No llmprobe reports indexed yet. Run llmprobe, then generate the manifest with: python3 scripts/generate-llmprobe-manifest.py (from the repository root)."
      : !rows.length ? "No runs match the current filters. Check GPU (including ‘other’), quantization, text, and comparable-scope filters."
      : "Inspect a run below for phase reasons, denominators, failures, and artifact links. Score sorting puts comparable probe scopes first; all other runs are marked not ranked. Compare optional cards only when measured, and compare the same depth.";
    const diagnostics = [...(manifest.skipped || []).map(x => "skipped: " + x), ...(manifest.warnings || []).map(x => "warning: " + x)];
    el("llmpDiagnostics").hidden = !diagnostics.length;
    el("llmpDiagnostics").querySelector("pre").textContent = diagnostics.join("\n");
    renderDetail(rows.find(r => r.path === selected));
    renderScatter();
  }
  el("llmpTbl").addEventListener("click", event => {
    const button = event.target.closest("button");
    if (!button) return;
    if (button.dataset.sort) {
      const key = button.dataset.sort, col = COLUMNS.find(c => c.key === key);
      sort = { key, dir: sort.key === key ? (sort.dir === "asc" ? "desc" : "asc") : col.num ? "desc" : "asc" };
    } else if (button.dataset.run) selected = button.dataset.run;
    render();
  });
  ["llmpRankable", "llmpSpRankable"].forEach(id => el(id).addEventListener("change", () => {
    el("llmpRankable").checked = el("llmpSpRankable").checked = el(id).checked;
    render();
  }));
  el("llmpPerf").addEventListener("change", render);
  ["llmpSpX", "llmpSpY"].forEach(id => el(id).addEventListener("change", renderScatter));
  async function load(force = false) {
    if (loading) return loading;
    if (loaded && !force) { render(); return; }
    ["llmpStatus", "llmpSpStatus"].forEach(id => el(id).textContent = "Loading llmprobe history…");
    ["llmpReload", "llmpSpReload"].forEach(id => el(id).disabled = true);
    loading = (async () => {
      try {
        const data = await loadDashboardJson(URL, force);
        if (data.schema_version !== 1 || !Array.isArray(data.runs)) throw new Error("Unsupported llmprobe manifest schema");
        manifest = data;
        runs = data.runs;
        loaded = true;
        render();
        populateGpuFilter();
        populateGpuHighlight();
      } catch (error) {
        loaded = false;
        runs = [];
        el("llmpTbl").innerHTML = "";
        el("llmpDiagnostics").hidden = true;
        renderDetail(null);
        clearScatter();
        ["llmpStatus", "llmpSpStatus"].forEach(id => el(id).textContent = "llmprobe history unavailable");
        const message = `${error.message}. Generate it with: python3 scripts/generate-llmprobe-manifest.py (from the repository root), serve benchmarks/ over HTTP, then click Reload manifest. Other tabs are unaffected.`;
        ["llmpMessage", "llmpSpMessage"].forEach(id => el(id).textContent = message);
      } finally {
        ["llmpReload", "llmpSpReload"].forEach(id => el(id).disabled = false);
        loading = null;
      }
    })();
    return loading;
  }
  ["llmpReload", "llmpSpReload"].forEach(id => el(id).addEventListener("click", () => load(true)));
  return { onTabActivated: () => load(), refresh: render, gpus: () => runs.map(gpuOf) };
})();
