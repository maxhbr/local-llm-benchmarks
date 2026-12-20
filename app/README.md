# Dashboard

The benchmark dashboard: a static single-page app over the derived files in
`../benchmarks/`. There is no build step — the browser loads the files as
they are.

## Run it

```bash
nix run .#serve                     # or: just serve
nix run .#serve -- --port 8080      # HTTP_PORT also works
nix run .#serve -- path/to/bench    # a different data directory
```

`serve` regenerates the derived files, serves the dashboard, and reloads the
browser whenever something changes, so the usual loop is "edit a benchmark
result, watch the page update".

What it does, in order:

1. runs `scripts/benchmarks.update.sh --no-serve` (the seven Python
   generators) before the first request, and again on every change;
2. serves `app/` first and `benchmarks/` second, so `index.html`, the JS and
   the CSS come from here while `datasets.json`, `llama-benchy.csv` and the
   `_*-scoreboards/manifest.json` files (llmprobe's as `manifest.json.gz`)
   come from the data directory;
3. pushes a Server-Sent Event to every open tab once regeneration finishes,
   which the injected snippet turns into `location.reload()`.

Changes under `benchmarks/` or `app/` trigger a regeneration. Files the
update script itself writes are excluded, so a regeneration cannot retrigger
itself. A failed regeneration keeps the previous outputs and logs to the
server console rather than taking the dashboard down.

## Layout

```
index.html          markup only: header, tab bar, panels, script tags
styles.css          all styling
overview.js         cross-tool overview logic (UMD: also required by tests/)
server.py           the dev server described above
js/core.js          tabs, data loading, global GPU/quant/text/date filters,
                    llama-benchy tables, cross-GPU factor matrix
js/aider-pertest.js per-test matrix and error analysis
js/tool-eval.js     tool-eval-bench leaderboard and matrices
js/llmprobe.js      llmprobe reports and scatter
js/overview-model.js wires the overview tab to core's data
```

The files are plain scripts sharing one global scope, not ES modules, so
`index.html` can stay loadable over `file://`-style static hosting and the
tests can `require`/`vm.runInNewContext` the sources directly.

**Load order matters twice.** `js/core.js` must come first: it defines
`DATASETS`, `LLAMA_ROWS`, the filter helpers and `esc()`. `js/overview-model.js`
must come last: it boots the overview against that data. Every other ordering
is free — the panels touch core's helpers only inside functions that run after
load.

## Filters

Four filters live in the header and apply to every panel through `core.js`:

| filter | matches on | unknown values |
| --- | --- | --- |
| GPU | the `<gpu>:`/`<gpu>-` prefix of the model, else the run's host | grouped as `other` |
| Quantization | bits-per-weight deduced from the name (`Q4_K_M`, `IQ2_XS`, `BF16`, …) | hidden while the range is narrowed |
| Text | wildcard patterns over the model / folder names | hidden while a pattern is set |
| After date | each run's own recorded date | hidden while a date is set |

Each of those has a counterpart in the **Highlight** group, which fades the
entries outside its selection instead of hiding them; entries outside the
highlight date fade, they are not removed. The two bound controls are
independent — a filter bound never fades anything, a highlight bound never
hides anything — so you can, say, hide everything older than January and
still fade last month's runs inside that set.

The date filter reads whatever each source records, so new benchmark types
work as soon as they carry a date somewhere a panel can pass to
`dateMatches()`:

- aider — `date` / `dirname` in `<run>/aider.computed.yaml`
- llama-benchy — the `date` and `run` columns of `llama-benchy.csv`, taken
  from the run directory the `llama-benchy.md` links to
- tool-eval-bench, llmprobe — `ts` in their `manifest.json` (or `manifest.json.gz`)

`parseWhen()` accepts all of those shapes (`YYYY-MM-DD`, dated directory
names, `YYYYmmdd-HHMMSS`, ISO timestamps) and compares against local
midnight of the selected day, so a same-day run always passes. Rows with no
date are hidden while the filter is active — that is the same rule the
quantization filter uses for an unknown bit size.

## Adding a panel

1. add the tab button and panel markup to `index.html` (a `.tab-section` group
   with `data-tab` / `id="panel-<tab>"`),
2. create `js/<name>.js` exporting a `window.<Name>` singleton with
   `onTabActivated(id)` and `refresh()` (see `js/tool-eval.js`),
3. add its `<script>` tag to `index.html` between `core.js` and
   `overview-model.js`, and wire the tab id in `core.js`'s `selectTab()`.

Manifest loading, the GPU/quant/text/date filters and the highlight/dim behaviour
all come from `core.js` — panels only render.

## Tests

```bash
node --test tests/*.js
```

The dashboard tests read the real sources rather than a copy, so they fail if
a module's shape changes incompatibly.
