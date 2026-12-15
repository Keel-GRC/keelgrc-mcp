/**
 * Load Keel's open crosswalk dataset for the public tools: the JSON published at
 * https://keelgrc.com/open-data/compliance-crosswalks.json (CC BY 4.0), the same file the
 * compliance-crosswalks repository carries.
 *
 * Fetch only on demand. A failed refresh never overwrites a validated snapshot.
 */
import { createHash } from 'node:crypto';
import type { CrosswalkDataset, DatasetSource } from './public-tools.js';

export const PUBLISHED_DATASET_URL = 'https://keelgrc.com/open-data/compliance-crosswalks.json';

interface PublishedDataset {
  meta?: { version?: string; controlCount?: number; frameworks?: Array<{ key?: unknown; name?: unknown }> };
  controls?: Array<{ key?: unknown; name?: unknown; description?: unknown; crosswalks?: unknown }>;
}

const str = (v: unknown) => (typeof v === 'string' ? v : '');

/** Map the published file onto the shape the tools read, dropping anything malformed. */
export function fromPublished(raw: PublishedDataset): CrosswalkDataset {
  const frameworks = (raw.meta?.frameworks ?? [])
    .map((f) => ({ key: str(f.key), name: str(f.name) }))
    .filter((f) => f.key && f.name);
  const keys = new Set(frameworks.map((f) => f.key));
  const controls = (raw.controls ?? [])
    .map((c) => {
      const crosswalks: Record<string, string[]> = {};
      if (c.crosswalks && typeof c.crosswalks === 'object') {
        for (const [k, refs] of Object.entries(c.crosswalks as Record<string, unknown>)) {
          if (!keys.has(k) || !Array.isArray(refs)) continue;
          const clean = refs.filter((r): r is string => typeof r === 'string' && r.length > 0);
          if (clean.length) crosswalks[k] = clean;
        }
      }
      return { key: str(c.key), name: str(c.name), description: str(c.description), crosswalks };
    })
    .filter((c) => c.key && c.name);
  if (frameworks.length === 0 || controls.length === 0) {
    throw new Error('the published dataset has no frameworks or no controls');
  }
  return { frameworks, controls };
}

const HOUR = 60 * 60 * 1000;
const MAX_AGE = 24 * HOUR;

type Snapshot = CrosswalkDataset & { provenance: NonNullable<CrosswalkDataset['provenance']> };

// The publisher hashes the original, ordered document without meta.version.
// Keep the permissive fromPublished adapter for callers with custom in-memory data.
function snapshot(raw: PublishedDataset, now: () => number, custom: boolean): Snapshot {
  // Preserve the original adapter for third-party dataset formats.
  // Its fingerprint describes the projected data, never an official release.
  if (custom) {
    const view = fromPublished(raw);
    const version = 'sha256-' + createHash('sha256').update(JSON.stringify(view)).digest('hex');
    return { ...view, provenance: { origin: 'custom', version, retrievedAt: new Date(now()).toISOString(), stale: false } };
  }
  if (!raw.meta?.version) throw new Error('missing dataset version');
  const { version, ...meta } = raw.meta;
  const bytes = JSON.stringify({ ...raw, meta }, null, 2) + '\n';
  if (version !== 'sha256-' + createHash('sha256').update(bytes).digest('hex')) {
    throw new Error('dataset version mismatch');
  }
  const data = fromPublished(raw);
  const keys = new Set(data.frameworks.map(f => f.key));
  if (data.frameworks.some(f => !f.key.trim() || !f.name.trim()) ||
      data.controls.some(c => !c.key.trim() || !c.name.trim())) {
    throw new Error('blank dataset identifier or name');
  }
  if (keys.size !== raw.meta.frameworks?.length || data.controls.length !== meta.controlCount ||
      new Set(data.controls.map(c => c.key)).size !== raw.controls?.length) {
    throw new Error('invalid dataset keys or count');
  }
  // A release must not lose mappings when projected into the public tool shape.
  const mapped = new Set<string>();
  for (const [index, c] of data.controls.entries()) {
    const original = raw.controls[index]!.crosswalks;
    if (!original || typeof original !== 'object' || Array.isArray(original) ||
        !Object.keys(c.crosswalks).length || !c.description.trim() ||
        JSON.stringify(original) !== JSON.stringify(c.crosswalks)) {
      throw new Error('invalid control or crosswalk');
    }
    for (const [key, refs] of Object.entries(c.crosswalks)) {
      if (refs.some(ref => !ref.trim()) || new Set(refs).size !== refs.length) {
        throw new Error('invalid clause references');
      }
      mapped.add(key);
    }
  }
  if (mapped.size !== keys.size) throw new Error('unmapped framework');
  return { ...data, provenance: { origin: 'published', version, retrievedAt: new Date(now()).toISOString(), stale: false } };
}

export function publishedDatasetSource(opts: {
  url?: string;
  fetch?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
} = {}): DatasetSource {
  const now = opts.now ?? Date.now;
  const url = opts.url ?? PUBLISHED_DATASET_URL;
  const ageOf = (snapshot: Snapshot) => now() - Date.parse(snapshot.provenance.retrievedAt);
  let cached: Snapshot | undefined;
  let pending: Promise<Snapshot> | undefined;

  async function refresh(): Promise<Snapshot> {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(new Error('dataset request timed out')), opts.timeoutMs ?? 5000);
    try {
      const response = await (opts.fetch ?? fetch)(url, {
        headers: { accept: 'application/json' }, signal: abort.signal,
      });
      if (!response.ok) throw new Error(`dataset request answered ${response.status}`);
      const next = snapshot(await response.json() as PublishedDataset, now, url !== PUBLISHED_DATASET_URL);
      abort.signal.throwIfAborted();
      cached = next;
      return next;
    } catch (error) {
      if (cached) {
        const age = ageOf(cached);
        if (age >= 0 && age < MAX_AGE) {
          return { ...cached, provenance: { ...cached.provenance, stale: true } };
        }
        throw new Error('dataset unavailable: cached release expired');
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  return () => {
    if (cached) {
      const age = ageOf(cached);
      if (age >= 0 && age < HOUR) return Promise.resolve(cached);
    }
    pending ??= refresh().finally(() => { pending = undefined; });
    return pending;
  };
}
