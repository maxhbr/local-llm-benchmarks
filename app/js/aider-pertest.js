// Aider per-test matrix and error analysis.
//
// Lazily loads aider-pertest.json on the first Per-test/Error tab.

// AIDER PER-TEST MATRIX
// Panel module; uses the helpers core.js defines (it must load first).
// Lazily loads aider-pertest.json on first visit
// to the "Per-test matrix" or "Error analysis" tab. Renders:
//   * a pass/fail grid of test-case (rows) × model (columns), keyed on
//     <lang>/<exercise> identity (aider runs tests in random order, so
//     order is never meaningful);
//   * the error-analysis tab: how often each model's run hit execution
//     errors (API error outputs, exhausted context windows, malformed
//     responses, syntax errors, test timeouts), per model, per error
//     type, and per test case — with a test × model count matrix.
// ====================================================================
window.AiderPerTest = (function () {
  const MANIFEST_URL = "aider-pertest.json";
  let MANIFEST = null;
  let COLS = [];
  let ROWS = [];
  let loaded = false;
  let loadStarted = false;
  let currentTab = null;

  // GPU/quant for a column, mirroring the aider-dataset helpers: model field
  // first (has the "openai/<host>:" prefix), folder dash-prefix as fallback.
  function gpuOf(c) {
    const m = gpuFromModel(c.model);
    if (m !== "other") return m;
    const seg = String(c.folder || "").split("-")[0];
    return KNOWN_GPUS.includes(seg) ? seg : "other";
  }
  function bitsOf(c) {
    return bitsFromName(c.model) ?? bitsFromName(c.folder);
  }
  // Columns visible under the current global GPU + quant + text filter.
  function viewColumns() {
    return COLS.filter(c =>
      gpuMatches(gpuOf(c)) && bitsMatch(bitsOf(c))
      && textMatches(c.model, c.folder, c.bench));
  }
  // Columns outside the highlight selection are greyed out, not hidden.
  const colDim = (c) => dimmed(gpuOf(c), bitsOf(c), c.model, c.folder, c.bench);

  // Pretty short model label: strip openai/<host>: prefix (same as loadAll).
  function shortModel(c) {
    return String(c.model || c.folder || "").replace(/^openai\//, "").replace(/^[^:]+:/, "");
  }

  function populateLangs() {
    const langs = [...new Set(ROWS.map(r => r.lang).filter(Boolean))].sort();
    for (const id of ["aptLang", "aeLang"]) {
      const sel = document.getElementById(id);
      const prev = sel.value;
      while (sel.options.length > 1) sel.remove(1);
      langs.forEach(l => {
        const o = document.createElement("option");
        o.value = l; o.textContent = l;
        sel.appendChild(o);
      });
      if (prev && langs.includes(prev)) sel.value = prev;
    }
  }

  function renderMatrix() {
    const tbl = document.getElementById("aptTbl");
    const metric = document.getElementById("aptMetric").value; // p2 | p1
    const lang = document.getElementById("aptLang").value;
    const hideFull = document.getElementById("aptHideFull").checked;
    const hideEmpty = document.getElementById("aptHideEmpty").checked;
    const q = document.getElementById("aptFilter").value.trim().toLowerCase();

    const minTasks = parseInt(document.getElementById("aptMinTasks").value, 10) || 0;
    const minPassPct = parseInt(document.getElementById("aptMinPass").value, 10) || 0;
    const minPass = minPassPct / 100;
    document.getElementById("aptMinPassVal").textContent = minPassPct + "%";

    // Per-column pass rate over all rows (the model's suite pass rate), for the
    // selected metric. Computed over every row so it is a stable model-quality
    // measure independent of the Lang/Filter row filters.
    const allCols = viewColumns();
    const colRate = {};
    for (const c of allCols) {
      let ran = 0, pass = 0;
      for (const r of ROWS) {
        const cell = r.results[c.column_id];
        if (cell && cell.status === "ran") { ran++; if (cell[metric] === true) pass++; }
      }
      colRate[c.column_id] = ran ? pass / ran : 0;
    }
    const cols = allCols
      .filter(c => (c.num_tests_run || 0) >= minTasks)
      .filter(c => colRate[c.column_id] >= minPass)
      .slice().sort((a, b) =>
        (a.folder + a.bench).localeCompare(b.folder + b.bench));

    // Header: sticky corner + one <th> per visible column.
    const head = ["<thead><tr>",
      `<th class="rowkey">test case</th>`,
      ...cols.map(c => {
        const sm = shortModel(c);
        const pill = c.bench === "aider-diff"
          ? ` <span class="pill">diff</span>` : "";
        const poisoned = (c.harness_poisoned_tests || 0) > 0;
        const poisonPill = poisoned
          ? ` <span class="pill poison" title="${
              esc("BROKEN HARNESS: " + c.harness_poisoned_tests
                + " test(s) in this run failed because the benchmark container's toolchain was broken — their FAILs are invalid, not model capability.")
            }">⚠harness</span>` : "";
        const tip = `${c.folder} / ${c.bench} · edit ${c.edit_format || "?"} · run ${c.run_dir} · ${c.num_tests_run} tests · ${Math.round(colRate[c.column_id] * 100)}% pass${poisoned ? ` · ⚠ ${c.harness_poisoned_tests} tests poisoned by broken container toolchain` : ""}`;
        return `<th class="${colDim(c) ? "dim" : ""}${poisoned ? " harness-poisoned" : ""}" title="${esc(tip)}"><span class="colname">${esc(sm)}${pill}${poisonPill}</span><span class="colrate">${Math.round(colRate[c.column_id] * 100)}%</span></th>`;
      }),
      "</tr></thead>"].join("");

    // Filter + sort rows.
    let rows = ROWS.filter(r =>
      (!lang || r.lang === lang) &&
      (!q || (r.row_id + " " + r.exercise).toLowerCase().includes(q)));

    if (hideEmpty || hideFull) {
      rows = rows.filter(r => {
        const cells = cols.map(c => r.results[c.column_id]).filter(Boolean);
        const ran = cells.filter(c => c.status === "ran");
        if (hideEmpty && ran.length === 0) return false;
        if (hideFull && ran.length > 0 && ran.every(c => c[metric] === true)) return false;
        return true;
      });
    }
    // Sort: most passes among visible columns first, then row_id.
    rows.sort((a, b) => {
      const pa = cols.reduce((n, c) => n + ((a.results[c.column_id] || {})[metric] ? 1 : 0), 0);
      const pb = cols.reduce((n, c) => n + ((b.results[c.column_id] || {})[metric] ? 1 : 0), 0);
      return pb - pa || a.row_id.localeCompare(b.row_id);
    });

    const body = "<tbody>" + rows.map(r => {
      const tds = cols.map(c => {
        const dc = colDim(c) ? ' class="dim"' : "";
        const cell = r.results[c.column_id];
        if (!cell) return `<td${dc}></td>`;
        if (cell.status === "error") return `<td${dc}><span class="badge zero" title="error">E</span></td>`;
        const v = cell[metric];
        const tip = `${v ? "PASS" : "FAIL"} (try ${cell.n ?? "?"}: p1=${cell.p1} p2=${cell.p2})`;
        if (v) return `<td${dc}><span class="badge good" title="${tip}">✓</span></td>`;
        if (cell.harness) {
          const names = Object.entries(cell.harness)
            .map(([s, n]) => `${s} ×${n}`).join(", ");
          const htip = `POISONED FAIL — the container's toolchain was broken while running this test (${esc(names)}), so the model never got a fair shot. NOT a model-capability signal.`;
          return `<td${dc}><span class="badge poison" title="${htip}">☣</span></td>`;
        }
        if (cell.err) return `<td${dc}><span class="badge warn" title="${esc(tip + " · exec errors: " + (cell.errd || "yes"))}">⚠</span></td>`;
        return `<td${dc}><span class="badge bad" title="${tip}">✗</span></td>`;
      }).join("");
      // Per-test pass rate over the visible columns only; models that did
      // not execute this test (no cell / not "ran") do not contribute.
      let rRan = 0, rPass = 0;
      for (const c of cols) {
        const cell = r.results[c.column_id];
        if (cell && cell.status === "ran") { rRan++; if (cell[metric] === true) rPass++; }
      }
      const rateStr = rRan ? `${Math.round(rPass / rRan * 100)}%` : "—";
      return `<tr><td class="rowkey" title="${esc(r.lang + "/" + r.exercise + " · " + rPass + "/" + rRan + " models passed")}">${esc(r.row_id)}<span class="rk-rate">${rateStr}</span></td>${tds}</tr>`;
    }).join("") + "</tbody>";

    tbl.innerHTML = head + body;

    const passing = rows.reduce((n, r) =>
      n + cols.reduce((m, c) => m + ((r.results[c.column_id] || {})[metric] ? 1 : 0), 0), 0);
    const ran = rows.reduce((n, r) =>
      n + cols.reduce((m, c) => m + (r.results[c.column_id] && r.results[c.column_id].status === "ran" ? 1 : 0), 0), 0);
    const execErr = rows.reduce((n, r) =>
      n + cols.reduce((m, c) => {
        const cell = r.results[c.column_id];
        return m + (cell && cell.err && cell[metric] !== true ? 1 : 0);
      }, 0), 0);
    const poisoned = rows.reduce((n, r) =>
      n + cols.reduce((m, c) => {
        const cell = r.results[c.column_id];
        return m + (cell && cell.harness && cell[metric] !== true ? 1 : 0);
      }, 0), 0);
    document.getElementById("aptStatus").textContent =
      `${rows.length} rows · ${cols.length} models · ${passing}/${ran} cells passing · ${execErr} exec errors`
      + (poisoned ? ` · ⚠ ${poisoned} POISONED cells (broken container toolchain — FAILs are invalid, not model capability)` : "")
      + hlSuffix(cols.filter(c => !colDim(c)).length);
  }

  // ====================================================================
  // ERROR ANALYSIS TAB ("aidererr")
  // ====================================================================
  // The five execution-error signals aider reports per test case. Keys
  // match the manifest cell's ``errs`` map (which the errd string also
  // uses). Labels + tooltips explain what each signal means.
  const SIGNAL_DEFS = [
    { key: "error_output",  label: "error outputs",
      tip: "API/LLM backend errors (retries exhausted, decoder failures, server 5xx …). Usually an endpoint problem, not a model-logic one." },
    { key: "ctx_exhausted",  label: "ctx exhausted",
      tip: "The context window was exhausted — the run lost track of token limits (often a missing/0 context size in the serving config) or the task simply outgrew the window." },
    { key: "malformed",     label: "malformed resp",
      tip: "The model produced a response aider could not parse as an edit — invalid search/replace blocks or unparseable output. A formatting/protocol weakness of the model." },
    { key: "syntax_error",  label: "syntax errors",
      tip: "The applied edit produced code with syntax errors. The model wrote broken code that still counted as a valid edit." },
    { key: "timeout",       label: "test timeouts",
      tip: "The exercise test suite timed out (hang, infinite loop, or a too-slow server)." },
    { key: "toolchain",     label: "broken toolchain",
      tip: "The benchmark container's own toolchain was broken while running this test (e.g. 'jest: not found' or a broken rust linker env). The FAIL is INVALID — the model could never pass it; not a model-capability signal. Runs with this signal are not comparable to healthy runs." },
  ];
  // Columns visible under the current global GPU + quant + text filter,
  // narrowed by this tab's own controls (min tasks + free-text filter).
  function aeColumns() {
    const minTasks = parseInt(document.getElementById("aeMinTasks").value, 10) || 0;
    const q = document.getElementById("aeFilter").value.trim().toLowerCase();
    return viewColumns()
      .filter(c => (c.num_tests_run || 0) >= minTasks)
      .filter(c => !q || (c.folder + " " + c.bench + " " + c.model).toLowerCase().includes(q))
      .slice().sort((a, b) => (a.folder + a.bench).localeCompare(b.folder + b.bench));
  }
  // A test counts as "only fails" when no visible column passed it.
  function aeRowPassed(r, cols, metric) {
    for (const c of cols) {
      const cell = r.results[c.column_id];
      if (cell && cell.status === "ran" && cell[metric] === true) return true;
    }
    return false;
  }
  function aeRows(cols, metric) {
    const lang = document.getElementById("aeLang").value;
    const onlyFails = document.getElementById("aeOnlyFails").checked;
    const q = document.getElementById("aeFilter").value.trim().toLowerCase();
    return ROWS.filter(r =>
      (!lang || r.lang === lang) &&
      (!q || (r.row_id + " " + r.exercise).toLowerCase().includes(q)) &&
      (!onlyFails || !aeRowPassed(r, cols, metric)));
  }
  function aeCountBadge(n, badFrom) {
    if (!n) return `<span class="badge zero">0</span>`;
    return `<span class="badge ${n >= badFrom ? "bad" : "warn"}">${n}</span>`;
  }
  function aePctBadge(pct) {
    if (pct == null) return "—";
    let cls = "zero";
    if (pct >= 0.25)     cls = "bad";
    else if (pct >= 0.05) cls = "warn";
    else if (pct > 0)    cls = "good";
    return `<span class="badge ${cls}">${Math.round(pct * 100)}%</span>`;
  }

  // Sparse fact base: one entry per (test, model) cell with any signal.
  function aeCells(cols, rows) {
    const out = [];
    for (const r of rows) {
      for (const c of cols) {
        const cell = r.results[c.column_id];
        if (!cell) continue;
        const errs = { ...(cell.errs || {}) };
        // Harness-poisoned cells carry their own per-signature map —
        // surface it as a distinct "toolchain" signal so these invalid
        // FAILs show up in the KPIs/tables like any other error signal.
        if (cell.harness) {
          const n = Object.values(cell.harness).reduce((a, b) => a + b, 0);
          errs.toolchain = (errs.toolchain || 0) + n;
        }
        if (Object.keys(errs).length || cell.status === "error") {
          out.push({ r, c, cell, errs });
        }
      }
    }
    return out;
  }

  function renderAiderErrors() {
    const tbl = document.getElementById("aeTbl");
    const view = document.getElementById("aeView").value;
    const wantCells = document.getElementById("aeCells").checked;
    const metric = document.getElementById("aptMetric").value; // p2 | p1
    const cols = aeColumns();
    const rows = aeRows(cols, metric);
    const cells = aeCells(cols, rows);

    // pass rate over each model's full run (all 225 rows) so the quality
    // column stays stable under this tab's row filters — same approach as
    // the per-test matrix tab. Computed but shown via tooltips only.
    const colRate = {};
    for (const c of cols) {
      let ran = 0, pass = 0;
      for (const r of ROWS) {
        const cell = r.results[c.column_id];
        if (cell && cell.status === "ran") { ran++; if (cell[metric] === true) pass++; }
      }
      colRate[c.column_id] = ran ? pass / ran : 0;
    }

    document.getElementById("aeKpis").innerHTML =
      mkAeKpis(cells, cols);

    let html;
    if (view === "bymodel")      html = aeModelTable(cols, rows, cells, metric, colRate);
    else if (view === "bysignal") html = aeSignalTable(cols, cells);
    else                          html = aeTestTable(cols, rows, cells, metric);
    if (wantCells) html += aeCellMatrix(cols, rows);
    tbl.innerHTML = html;

    // per-table column sorting (state on the table element)
    tbl.querySelectorAll("thead th[data-col]").forEach(th => {
      th.addEventListener("click", () => {
        const col = th.dataset.col;
        const t = th.closest("table");
        if (t.dataset.sortCol === col) t.dataset.sortDir = t.dataset.sortDir === "asc" ? "desc" : "asc";
        else { t.dataset.sortCol = col; t.dataset.sortDir = "desc"; }
        renderAiderErrors();
      });
    });

    document.getElementById("aeStatus").textContent =
      `${cols.length} models · ${rows.length} tests · ${cells.length} cells with error signals`
      + hlSuffix(cols.filter(c => !colDim(c)).length);
  }

  function mkAeKpis(cells, cols) {
    const total = {};
    let blockErr = 0, passAfter = 0;
    for (const x of cells) {
      if (x.cell.status === "error") { blockErr++; continue; }
      if (x.cell.p2 === true) passAfter++;
      for (const [k, v] of Object.entries(x.errs)) total[k] = (total[k] || 0) + v;
    }
    const modelsHit = new Set(cells.map(x => x.c.column_id));
    let worst = { rid: "—", model: "—", n: 0 };
    for (const x of cells) {
      const n = Object.values(x.errs).reduce((a, b) => a + b, 0);
      if (n > worst.n) worst = { rid: x.r.row_id, model: shortModel(x.c), n };
    }
    const kpis = [
      ["affected cells", cells.length],
      ["models with errors", modelsHit.size + " / " + cols.length],
      ["api error outputs", total.error_output || 0],
      ["ctx exhausted", total.ctx_exhausted || 0],
      ["malformed responses", total.malformed || 0],
      ["syntax errors", total.syntax_error || 0],
      ["test timeouts", total.timeout || 0],
      ["broken toolchain", (total.toolchain || 0) + (total.toolchain ? " (POISONED FAILs — invalid results)" : "")],
      ["no-result blocks", blockErr],
      ["passed anyway", passAfter + (cells.length ? " (" + Math.round(passAfter / cells.length * 100) + "%)" : "")],
    ];
    if (worst.n > 0) kpis.push(["worst cell", esc(worst.rid + " @ " + worst.model) + ` <span class="pill">${worst.n}</span>`]);
    return kpis.map(([k, v]) =>
      `<div class="kpi"><div class="label">${k}</div><div class="value">${v}</div></div>`
    ).join("");
  }

  // ---- per-model table: one row per model column ----
  function aeModelTable(cols, rows, cells, metric, colRate) {
    // aggregate per column
    const stat = new Map();
    for (const c of cols) stat.set(c.column_id, {
      c, signals: {}, affected: 0, affectedFail: 0, ran: 0, passed: 0,
      blocks: 0, topTests: [],
    });
    for (const r of rows) {
      for (const c of cols) {
        const s = stat.get(c.column_id);
        const cell = r.results[c.column_id];
        if (!cell) continue;
        if (cell.status === "ran") {
          s.ran++;
          if (cell[metric] === true) s.passed++;
        } else {
          s.blocks++;
        }
        const keys = Object.keys(cell.errs || {});
        const harnessN = cell.harness
          ? Object.values(cell.harness).reduce((a, b) => a + b, 0) : 0;
        if (cell.status === "error" || keys.length || harnessN) {
          s.affected++;
          if (cell.status === "error" || cell[metric] !== true) s.affectedFail++;
          const total = keys.reduce((n, k) => n + cell.errs[k], 0) + harnessN;
          for (const k of keys) s.signals[k] = (s.signals[k] || 0) + cell.errs[k];
          if (harnessN) s.signals.toolchain = (s.signals.toolchain || 0) + harnessN;
          if (cell.status === "error") s.signals.no_result = (s.signals.no_result || 0) + 1;
          s.topTests.push({ rid: r.row_id, total });
        }
      }
    }
    const t = document.getElementById("aeTbl");
    const sortCol = t.dataset.sortCol || "affectedFail";
    const sortDir = t.dataset.sortDir === "asc" ? 1 : -1;
    const keyOf = (s) => {
      if (sortCol === "model") return (s.c.folder + s.c.bench).toLowerCase();
      if (sortCol === "passRate") return s.ran ? s.passed / s.ran : -1;
      if (sortCol === "ran") return s.ran;
      if (sortCol === "affected") return s.affected;
      if (sortCol === "affectedFail") return s.affectedFail;
      if (sortCol === "blocks") return s.blocks;
      if (sortCol === "no_result") return s.signals.no_result || 0;
      if (sortCol === "topTests") return s.topTests.reduce((n, x) => n + x.total, 0);
      return s.signals[sortCol] || 0; // signal columns
    };
    const arr = [...stat.values()].filter(s => s.affected > 0 || s.blocks > 0 || s.ran > 0);
    arr.sort((a, b) => {
      const ka = keyOf(a), kb = keyOf(b);
      if (typeof ka === "string") return -sortDir * ka.localeCompare(kb);
      return sortDir * (ka - kb);
    });
    const head = "<thead><tr>" +
      `<th data-col="model" class="rowkey">model</th>` +
      `<th data-col="passRate" title="share of the tests this model ran that passed (any try) — quality context for the error counts">pass rate</th>` +
      `<th data-col="ran" class="num" title="tests executed in the selected rows">ran</th>` +
      SIGNAL_DEFS.map(d =>
        `<th data-col="${d.key}" class="num" title="${esc(d.tip)}">${d.label}</th>`).join("") +
      `<th data-col="no_result" class="num" title="test blocks with no outcome at all (exception during the test case)">no result</th>` +
      `<th data-col="affectedFail" class="num" title="tests with ≥1 error signal that still failed — the model likely never got a fair shot at these">affected failed</th>` +
      `<th data-col="affected" class="num" title="tests with ≥1 error signal, passed or not">affected all</th>` +
      `<th data-col="topTests" title="tests with ≥1 error signal, ordered by signal count — where the errors concentrate">top affected tests</th>` +
      "</tr></thead>";
    const body = "<tbody>" + arr.map(s => {
      const suiteTip = esc(s.c.folder + " / " + s.c.bench + " · edit " + (s.c.edit_format || "?")
        + " · run " + s.c.run_dir + " · " + s.c.num_tests_run + " tests total"
        + " · suite pass rate " + Math.round((colRate[s.c.column_id] || 0) * 100) + "%");
      if (!s.affected && !s.blocks) {
        // clean model — single row summary (only when it ran something)
        return `<tr class="${colDim(s.c) ? "dim" : ""}">` +
          `<td class="rowkey" title="${suiteTip}">${esc(shortModel(s.c))}` +
          (s.c.bench === "aider-diff" ? ` <span class="pill">diff</span>` : "") + `</td>` +
          `<td>${aePctBadge(s.ran ? s.passed / s.ran : null)}</td>` +
          `<td class="num">${s.ran}</td>` +
          SIGNAL_DEFS.map(d => `<td class="num">${aeCountBadge(0, 1)}</td>`).join("") +
          `<td class="num">${aeCountBadge(0, 1)}</td>` +
          `<td class="num">${aeCountBadge(0, 1)}</td>` +
          `<td class="num">${aeCountBadge(0, 1)}</td>` +
          `<td>clean run</td></tr>`;
      }
      const top = s.topTests.slice().sort((a, b) => b.total - a.total).slice(0, 4)
        .map(x => `${esc(x.rid)} (${x.total})`).join(", ");
      return `<tr class="${colDim(s.c) ? "dim" : ""}">` +
        `<td class="rowkey" title="${suiteTip}">${esc(shortModel(s.c))}` +
        (s.c.bench === "aider-diff" ? ` <span class="pill">diff</span>` : "") + `</td>` +
        `<td>${aePctBadge(s.ran ? s.passed / s.ran : null)}</td>` +
        `<td class="num">${s.ran}</td>` +
        SIGNAL_DEFS.map(d => `<td class="num" title="${esc(d.tip)}">${aeCountBadge(s.signals[d.key] || 0, 20)}</td>`).join("") +
        `<td class="num">${aeCountBadge(s.blocks, 1)}</td>` +
        `<td class="num">${aeCountBadge(s.affectedFail, 1)}</td>` +
        `<td class="num">${aeCountBadge(s.affected, 1)}</td>` +
        `<td>${esc(top)}</td>` +
        `</tr>`;
    }).join("") + "</tbody>";
    return head + body;
  }

  // ---- per-signal table: one row per error type ----
  function aeSignalTable(cols, cells) {
    const per = new Map(); // signal -> {total, models: Map, tests: Map}
    for (const x of cells) {
      if (x.cell.status === "error") {
        bump(per, "no_result", "no-result blocks", x, 1);
        continue;
      }
      for (const [k, v] of Object.entries(x.errs)) {
        bump(per, k, SIGNAL_DEFS.find(d => d.key === k)?.label || k, x, v);
      }
    }
    function bump(map, key, label, x, v) {
      if (!map.has(key)) map.set(key, { key, label, total: 0, models: new Map(), tests: new Map() });
      const e = map.get(key);
      e.total += v;
      e.models.set(x.c.column_id, (e.models.get(x.c.column_id) || 0) + v);
      e.tests.set(x.r.row_id, (e.tests.get(x.r.row_id) || 0) + v);
    }
    const t = document.getElementById("aeTbl");
    const sortCol = t.dataset.sortCol || "total";
    const sortDir = t.dataset.sortDir === "asc" ? 1 : -1;
    const arr = [...per.values()].sort((a, b) =>
      typeof a[sortCol] === "string" ? -sortDir * a[sortCol].localeCompare(b[sortCol])
        : sortDir * ((a[sortCol] || 0) - (b[sortCol] || 0)));
    const head = "<thead><tr>" +
      `<th data-col="label">error signal</th>` +
      `<th data-col="total" class="num" title="sum over all selected cells (per-try counts)">total</th>` +
      `<th class="num" title="distinct models hit">models</th>` +
      `<th class="num" title="distinct test cases hit">tests</th>` +
      `<th title="models most affected (signal count, best 5)">top models</th>` +
      `<th title="test cases most affected (signal count, best 5)">top tests</th>` +
      "</tr></thead>";
    const body = "<tbody>" + arr.map(e => {
      const def = SIGNAL_DEFS.find(d => d.key === e.key);
      const topModels = [...e.models.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5)
        .map(([cid, n]) => {
          const c = cols.find(cc => cc.column_id === cid);
          return `${esc(c ? shortModel(c) : cid)}: ${n}`;
        }).join(", ");
      const topTests = [...e.tests.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5)
        .map(([rid, n]) => `${esc(rid)}: ${n}`).join(", ");
      return `<tr>` +
        `<td class="rowkey" title="${esc(def ? def.tip : e.label)}">${esc(e.label)}</td>` +
        `<td class="num">${aeCountBadge(e.total, 1)}</td>` +
        `<td class="num">${e.models.size}</td>` +
        `<td class="num">${e.tests.size}</td>` +
        `<td>${esc(topModels)}</td>` +
        `<td>${esc(topTests)}</td>` +
        `</tr>`;
    }).join("") + "</tbody>";
    return head + body;
  }

  // ---- per-test table: one row per test case ----
  function aeTestTable(cols, rows, cells, metric) {
    const per = new Map(); // row_id -> facts
    for (const r of rows) {
      const facts = { r, total: 0, models: 0, sig: {}, sigModels: {}, worstN: 0, worstCol: null };
      for (const c of cols) {
        const cell = r.results[c.column_id];
        if (!cell) continue;
        const keys = Object.keys(cell.errs || {});
        const harnessN = cell.harness
          ? Object.values(cell.harness).reduce((a, b) => a + b, 0) : 0;
        if (cell.status === "error" || keys.length || harnessN) {
          facts.models++;
          for (const [k, v] of Object.entries(cell.errs || {})) {
            facts.sig[k] = (facts.sig[k] || 0) + v;
            facts.total += v;
            (facts.sigModels[k] = facts.sigModels[k] || []).push(shortModel(c));
          }
          if (harnessN) {
            facts.sig.toolchain = (facts.sig.toolchain || 0) + harnessN;
            facts.total += harnessN;
            (facts.sigModels.toolchain = facts.sigModels.toolchain || []).push(shortModel(c));
          }
          if (cell.status === "error") facts.total += 1;
          const n = keys.reduce((m, k) => m + cell.errs[k], 0);
          if (n > facts.worstN) { facts.worstN = n; facts.worstCol = c; }
        }
      }
      if (facts.total > 0 || facts.models > 0) per.set(r.row_id, facts);
    }
    const t = document.getElementById("aeTbl");
    const sortCol = t.dataset.sortCol || "total";
    const sortDir = t.dataset.sortDir === "asc" ? 1 : -1;
    let arr = [...per.values()];
    arr.sort((a, b) => sortCol === "test"
      ? -sortDir * a.r.row_id.localeCompare(b.r.row_id)
      : sortDir * ((a[sortCol] || 0) - (b[sortCol] || 0)));
    const head = "<thead><tr>" +
      `<th data-col="test" class="rowkey">test case</th>` +
      SIGNAL_DEFS.map(d =>
        `<th data-col="sig_${d.key}" class="num" title="${esc(d.tip)}">${d.label}</th>`).join("") +
      `<th data-col="total" class="num" title="sum of all signals across models">total</th>` +
      `<th data-col="models" class="num" title="models with ≥1 signal on this test">models</th>` +
      `<th title="model with the highest signal count on this test">worst model</th>` +
      "</tr></thead>";
    const body = "<tbody>" + arr.map(e => {
      const w = e.worstCol
        ? `<td class="${colDim(e.worstCol) ? "dim" : ""}" title="${esc(e.worstN + " signal(s) · " + e.worstCol.folder + " / " + e.worstCol.bench + " · run " + e.worstCol.run_dir)}">${esc(shortModel(e.worstCol))}</td>`
        : `<td>—</td>`;
      return `<tr>` +
        `<td class="rowkey" title="${esc(e.r.lang + "/" + e.r.exercise)}">${esc(e.r.row_id)}</td>` +
        SIGNAL_DEFS.map(d => {
          const n = e.sig[d.key] || 0;
          const models = e.sigModels[d.key] || [];
          return `<td class="num" title="${esc(models.join(", "))}">${aeCountBadge(n, 1)}</td>`;
        }).join("") +
        `<td class="num">${aeCountBadge(e.total, 1)}</td>` +
        `<td class="num">${e.models}</td>` +
        w +
        `</tr>`;
    }).join("") + "</tbody>";
    return head + body;
  }

  // ---- optional appended matrix: test × model signal counts ----
  function aeCellMatrix(cols, rows) {
    const head = `<thead><tr><th class="rowkey">test case</th>` +
      cols.map(c => {
        const poisoned = (c.harness_poisoned_tests || 0) > 0;
        const cls = (colDim(c) ? "dim" : "") + (poisoned ? " harness-poisoned" : "");
        const tip = c.folder + " / " + c.bench + " · run " + c.run_dir
          + (poisoned ? ` · ⚠ ${c.harness_poisoned_tests} tests poisoned by broken container toolchain` : "");
        return `<th class="${cls}" title="${esc(tip)}">${esc(shortModel(c))}`
          + (poisoned ? ` <span class="pill poison">⚠harness</span>` : "") + `</th>`;
      }).join("") +
      `</tr></thead>`;
    const body = "<tbody>" + rows.map(r => {
      const tds = cols.map(c => {
        const cls = colDim(c) ? ' class="dim"' : "";
        const cell = r.results[c.column_id];
        if (!cell) return `<td${cls}></td>`;
        if (cell.status === "error") {
          return `<td${cls}><span class="badge zero" title="test block produced no outcome">E</span></td>`;
        }
        if (cell.harness && cell.p2 !== true) {
          const names = Object.entries(cell.harness)
            .map(([s, n]) => `${s} ×${n}`).join(", ");
          return `<td${cls}><span class="badge poison" title="${esc("BROKEN HARNESS: " + names + " — FAIL is invalid, not model capability")}">☣</span></td>`;
        }
        const keys = Object.keys(cell.errs || {});
        if (!keys.length) return `<td${cls}></td>`;
        const total = keys.reduce((n, k) => n + cell.errs[k], 0);
        const names = keys.map(k => SIGNAL_DEFS.find(d => d.key === k)?.label || k).join(", ");
        const tip = esc(`${cell.errd} · ${cell.p2 ? "still passed" : "failed"} (${names})`);
        return `<td${cls}><span class="badge ${total >= 5 ? "bad" : "warn"}" title="${tip}">${total}</span></td>`;
      }).join("");
      return `<tr><td class="rowkey">${esc(r.row_id)}</td>${tds}</tr>`;
    }).join("") + "</tbody>";
    const cap = `<p class="llmp-note" style="margin-top: 24px;">test case × model — cell = total error-signal count on that test; E = no outcome at all; ☣ magenta = the container's toolchain was broken for that test (poisoned FAIL — invalid, not model capability). Hover a cell for the breakdown and outcome.</p>`;
    return cap + `<table class="grid">${head}${body}</table>`;
  }

  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function wireListeners() {
    ["aptMetric", "aptMinTasks", "aptMinPass", "aptLang", "aptHideFull", "aptHideEmpty", "aptFilter"]
      .forEach(id => document.getElementById(id).addEventListener("input", render));
    ["aeMinTasks", "aeView", "aeLang", "aeOnlyFails", "aeCells", "aeFilter"]
      .forEach(id => document.getElementById(id).addEventListener("input", renderAiderErrors));
  }

  // render both views (matrix + error analysis); cheap enough to always do both.
  function render() {
    renderMatrix();
    renderAiderErrors();
  }

  async function load() {
    if (loaded || loadStarted) return;
    loadStarted = true;
    try {
      const res = await fetch(MANIFEST_URL, { cache: "no-cache" });
      if (!res.ok) throw new Error(`${MANIFEST_URL}: ${res.status} ${res.statusText}`);
      MANIFEST = await res.json();
      COLS = MANIFEST.columns || [];
      ROWS = MANIFEST.rows || [];
      populateLangs();
      wireListeners();
      render();
      loaded = true;
    } catch (e) {
      loadStarted = false;
      const cur = errorsEl.textContent;
      errorsEl.textContent = (cur ? cur + "\n" : "") +
        `aider-pertest: ${e.message || e}`;
    }
  }

  function onTabActivated(tabId) {
    currentTab = tabId;
    load().then(() => { if (loaded) render(); });
  }

  // Re-render after a global GPU/quant/text filter change.
  function refresh() {
    if (!loaded) return;
    populateLangs();
    render();
  }

  return { onTabActivated, load, refresh };
})();
