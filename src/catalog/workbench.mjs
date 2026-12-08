import { join } from 'node:path';
import { refreshCatalog, validateCatalog } from './catalog.mjs';
import { loadCatalog, saveCatalog } from './catalog-store.mjs';
import { selectRoute } from './router.mjs';

export function catalogPath(cwd) { return join(cwd, '.runtime', 'catalog.json'); }

export async function syncWorkbench(cwd, options = {}) {
  const catalog = await refreshCatalog(options);
  await saveCatalog(catalogPath(cwd), catalog);
  return catalogSummary(catalog);
}

export function catalogSummary(catalog) {
  validateCatalog(catalog);
  return {
    mode: 'metadata-only-no-inference', fetchedAt: catalog.fetchedAt,
    source: catalog.source, attribution: catalog.attribution,
    modelCount: catalog.modelCount, evaluatedModels: catalog.evaluatedModels,
    shortlist: catalog.shortlist, endpointCount: catalog.candidates.length,
    diagnostics: catalog.diagnostics,
    liveReady: false, spendingProtectionActive: false,
  };
}

export async function statusWorkbench(cwd) {
  try { return catalogSummary(await loadCatalog(catalogPath(cwd))); }
  catch (error) {
    return {
      mode: 'metadata-only-no-inference', liveReady: false, spendingProtectionActive: false,
      catalog: error?.code === 'ENOENT' ? 'missing-run-runtime-refresh' : 'invalid-refresh-required',
    };
  }
}

export function previewCatalog(catalog, { dataClass = 'public', now = Date.now() } = {}) {
  validateCatalog(catalog);
  if (!['public', 'private'].includes(dataClass)) throw new TypeError('preview data class must be public or private');
  const scores = catalog.candidates.map((c) => c.quality?.score).filter(Number.isFinite);
  // This is a hypothetical comparison, NOT permission to send user data anywhere.
  const task = {
    type: 'coding', dataClass, requiredCapabilities: ['tools'],
    minQuality: Math.max(0, (scores.length ? Math.max(...scores) : 100) - 10),
    inputTokenUpperBound: 8000, maxOutputTokens: 2000, maxRequestMicros: 100_000,
    allowedEndpointIds: dataClass === 'public' ? catalog.candidates.map((c) => c.id) : [],
  };
  const candidates = catalog.candidates.map((candidate) => ({ ...candidate, dataClasses: dataClass === 'public' ? ['public'] : [] }));
  const selection = selectRoute({ task, candidates, availableMicros: 100_000, now });
  return {
    mode: 'hypothetical-preview-no-inference', actualSpendMicros: 0,
    budgetMeaning: 'USD 0.10 scenario, not remaining monthly balance',
    privacyMeaning: 'Public comparison only; no endpoint trust granted. Private preview is denied.',
    assumptions: task, selection, attribution: catalog.attribution,
    liveReady: false, spendingProtectionActive: false,
  };
}

export function previewSummary(preview) {
  const rejected = {};
  for (const decision of preview.selection.decisions) {
    if (!decision.eligible) rejected[decision.reason] = (rejected[decision.reason] ?? 0) + 1;
  }
  return {
    mode: preview.mode, actualSpendMicros: 0, liveReady: false, spendingProtectionActive: false,
    budgetMeaning: preview.budgetMeaning, privacyMeaning: preview.privacyMeaning,
    dataClass: preview.assumptions.dataClass, minQuality: preview.assumptions.minQuality,
    selected: preview.selection.selected, reason: preview.selection.reason,
    candidateCount: preview.selection.decisions.length, rejected,
    attribution: preview.attribution,
  };
}

export async function previewWorkbench(cwd, options) {
  return previewSummary(previewCatalog(await loadCatalog(catalogPath(cwd)), options));
}
