// Cross-tool overview tab wiring (BenchmarkOverview from overview.js).
//
// Loads last: it boots the overview against the data core.js loads.

window.ModelOverview = BenchmarkOverview.create({
  document,
  getBase: () => ({ aider: DATASETS, llama: LLAMA_ROWS }),
  baseReady: BASE_READY,
  loadJson: loadDashboardJson,
  bitsFromName,
  matches: r => gpuMatches(r.gpu) && bitsMatch(r.bits) && textMatches(r.name, ...r.names)
    && dateMatches(r.when),
  dimmed: r => dimmed(r.gpu, r.bits, r.when, r.name, ...r.names),
  onSourcesChanged: () => { populateGpuFilter(); populateGpuHighlight(); },
});
window.ModelOverview.load();
