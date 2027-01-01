/**
 * Dynamic AGY model catalog helper (pure ESM, zero `@deepseek-ai/*` deps).
 *
 * Groups flat CLI model IDs returned by `agy models` into UI-ready entries
 * (`{ id, displayName, vendor, isNew, efforts, defaultEffort }`) and supports
 * search + vendor/new filtering for DSH quick-send pickers (`交给 AGY` / `/agy`).
 */
import { MODEL_CATALOG, isKnownCliModelId, modelBaseId, modelEffort } from './model-router.mjs';

const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max'];

const BUILTIN_FAMILIES = new Set(
  Object.values(MODEL_CATALOG.cli).map((id) => modelBaseId(id)).filter(Boolean),
);

function detectVendor(baseId) {
  if (baseId.startsWith('gemini-')) return 'gemini';
  if (baseId.startsWith('claude-')) return 'claude';
  if (baseId.startsWith('gpt-')) return 'gpt';
  if (/^o\d/.test(baseId)) return 'openai';
  return 'other';
}

function formatDisplayName(baseId) {
  const parts = String(baseId || '').split('-').filter(Boolean);
  return parts
    .map((part) => {
      if (part === 'gpt') return 'GPT';
      if (/^\d+$/.test(part)) return part;
      return part.charAt(0).toUpperCase() + part.slice(1);
    })
    .join(' ')
    .replace(/\b(\d+)\s+(\d+)\b/g, '$1.$2');
}

/**
 * Group flat CLI model IDs into structured catalog entries.
 * Newly discovered families (not in built-in `MODEL_CATALOG.cli`) are tagged `isNew: true`.
 */
export function buildDynamicModelCatalog(availableModels = [], { includeAuto = true } = {}) {
  const grouped = new Map();
  for (const raw of Array.isArray(availableModels) ? availableModels : []) {
    const id = String(raw || '').trim().toLowerCase();
    if (!id || !isKnownCliModelId(id) || /^gemini-pro-orchestrator/i.test(id)) continue;
    const base = modelBaseId(id);
    if (!base) continue;
    if (!grouped.has(base)) {
      grouped.set(base, new Set());
    }
    const effort = modelEffort(id);
    if (effort) grouped.get(base).add(effort);
  }

  const entries = [];
  for (const [base, effortSet] of grouped.entries()) {
    const efforts = EFFORT_ORDER.filter((eff) => effortSet.has(eff));
    const defaultEffort = efforts.includes('medium')
      ? 'medium'
      : (efforts[0] || '');
    const vendor = detectVendor(base);
    entries.push({
      id: base,
      displayName: formatDisplayName(base),
      vendor,
      isNew: vendor === 'gemini' && !BUILTIN_FAMILIES.has(base),
      efforts,
      defaultEffort,
    });
  }

  entries.sort((a, b) => {
    if (a.isNew !== b.isNew) return a.isNew ? -1 : 1;
    if (a.vendor !== b.vendor) {
      const rank = { gemini: 0, claude: 1, gpt: 2, openai: 3, other: 9 };
      return (rank[a.vendor] ?? 9) - (rank[b.vendor] ?? 9);
    }
    return a.id.localeCompare(b.id);
  });

  if (includeAuto) {
    entries.push({
      id: 'auto',
      displayName: 'Auto（沿用桥自动路由）',
      vendor: 'auto',
      isAuto: true,
      isNew: false,
      efforts: [],
      defaultEffort: '',
    });
  }

  return entries;
}

/**
 * Filter dynamic catalog entries by search query, vendor chip, or `onlyNew`.
 */
export function filterModelCatalog(catalog = [], { query = '', vendor = 'all', onlyNew = false } = {}) {
  const q = String(query || '').trim().toLowerCase();
  const v = String(vendor || 'all').trim().toLowerCase();
  return (Array.isArray(catalog) ? catalog : []).filter((entry) => {
    if (onlyNew && !entry.isNew) return false;
    if (v && v !== 'all' && entry.vendor !== v) return false;
    if (!q) return true;
    const name = String(entry.displayName || '').toLowerCase();
    const id = String(entry.id || '').toLowerCase();
    return name.includes(q) || id.includes(q);
  });
}

/**
 * Resolve a picked catalog entry + effort to a concrete `agy_run` `model` value.
 */
export function resolveCatalogSelection(entry, effort = '') {
  if (!entry || entry.isAuto || entry.id === 'auto') return 'auto';
  const chosen = String(effort || entry.defaultEffort || '').trim().toLowerCase();
  if (!chosen || !Array.isArray(entry.efforts) || entry.efforts.length === 0) {
    return entry.id;
  }
  const effective = entry.efforts.includes(chosen)
    ? chosen
    : (entry.defaultEffort || entry.efforts[0]);
  return `${entry.id}-${effective}`;
}
