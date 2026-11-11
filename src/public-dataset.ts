/**
 * Load Keel's open crosswalk dataset for the public tools: the JSON published at
 * https://keelgrc.com/open-data/compliance-crosswalks.json (CC BY 4.0), the same file the
 * compliance-crosswalks repository carries.
 *
 * Fetched once, on the first public tool call, and kept for the life of the process. A
 * failed fetch is not cached, so the next call tries again.
 */
import type { CrosswalkDataset, DatasetSource } from './public-tools.js';

export const PUBLISHED_DATASET_URL = 'https://keelgrc.com/open-data/compliance-crosswalks.json';

interface PublishedDataset {
  meta?: { frameworks?: Array<{ key?: unknown; name?: unknown }> };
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

export function publishedDatasetSource(opts: { url?: string; fetch?: typeof fetch } = {}): DatasetSource {
  let pending: Promise<CrosswalkDataset> | null = null;
  return () => {
    if (!pending) {
      pending = (async () => {
        const res = await (opts.fetch ?? fetch)(opts.url ?? PUBLISHED_DATASET_URL, {
          headers: { accept: 'application/json' },
        });
        if (!res.ok) throw new Error(`${opts.url ?? PUBLISHED_DATASET_URL} answered ${res.status}`);
        return fromPublished((await res.json()) as PublishedDataset);
      })();
      pending.catch(() => {
        pending = null;
      });
    }
    return pending;
  };
}
