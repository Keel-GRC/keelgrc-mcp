/**
 * The public crosswalk tools (D1217 a): three read-only tools that answer from Keel's open
 * crosswalk dataset and need no Keel account or API key.
 *
 *   frameworks_list    the frameworks the dataset covers
 *   crosswalk_lookup   the Keel controls two frameworks share, with the clauses on each side
 *   requirement_get    the Keel controls mapped to one clause, and what else each one counts toward
 *
 * The data is the open dataset (CC BY 4.0) and nothing more: control keys, names and
 * descriptions, and clause references. No clause title or clause text is served, because
 * the dataset publishes none and a standard's own wording is not Keel's to redistribute.
 *
 * The stdio server loads the published JSON (`./public-dataset.ts`). The hosted server at
 * app.keelgrc.com/mcp runs the same module, fed from Keel's control library directly. The
 * two copies are meant to stay identical; change both together.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

export interface CrosswalkControl {
  key: string;
  name: string;
  description: string;
  /** Framework key to the clause refs this control maps to. */
  crosswalks: Record<string, string[]>;
}

export interface CrosswalkDataset {
  /** Optional so existing callers that supply their own datasets still work. */
  provenance?: {
    origin: 'published' | 'hosted-catalog' | 'custom';
    version: string;
    retrievedAt: string;
    stale: boolean;
  };
  frameworks: Array<{ key: string; name: string }>;
  controls: CrosswalkControl[];
}

export interface PublicToolLinks {
  /** Marketing site origin, e.g. https://keelgrc.com. */
  site: string;
  /** App origin, e.g. https://app.keelgrc.com. */
  app: string;
}

export const PUBLIC_TOOL_NAMES = [
  'frameworks_list',
  'crosswalk_lookup',
  'requirement_get',
] as const;

export const PUBLIC_DATASET_LICENSE = {
  license: 'CC-BY-4.0',
  attribution: 'NorthStar Systems and Operations, LLC (https://keelgrc.com)',
  source: 'https://keelgrc.com/open-source/',
} as const;

const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

/** Normalize a framework argument: key or name, any case, spaces or dashes. */
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '');

/** Normalize a clause ref for matching: case and spacing only, punctuation kept. */
const normRef = (s: string) => s.trim().toLowerCase().replace(/\s+/g, '');

function text(value: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(value) }] };
}

function fail(message: string) {
  return { isError: true, content: [{ type: 'text' as const, text: message }] };
}

/** Either a dataset in hand or a loader for one. The stdio server fetches it on first use. */
export type DatasetSource = () => CrosswalkDataset | Promise<CrosswalkDataset>;

function indexOf(data: CrosswalkDataset) {
  const byKey = new Map(data.frameworks.map((f) => [f.key, f]));
  const byNorm = new Map<string, { key: string; name: string }>();
  for (const f of data.frameworks) {
    byNorm.set(norm(f.key), f);
    byNorm.set(norm(f.name), f);
  }
  return (arg: string) => byKey.get(arg) ?? byNorm.get(norm(arg)) ?? null;
}

export function registerPublicTools(
  server: McpServer,
  source: DatasetSource,
  links: PublicToolLinks,
): void {
  const load = async () => {
    const data = await source();
    return { data, resolve: indexOf(data) };
  };
  const unknown = (data: CrosswalkDataset, arg: string) =>
    fail(
      `"${arg}" is not a framework in Keel's crosswalk dataset. Use one of these keys: ${data.frameworks.map((f) => f.key).join(', ')}.`,
    );
  const guarded = async <T>(run: () => Promise<T>) => {
    try {
      return await run();
    } catch (e) {
      return fail(`Keel's crosswalk dataset could not be loaded: ${(e as Error).message}`);
    }
  };

  const site = links.site.replace(/\/+$/, '');
  const app = links.app.replace(/\/+$/, '');
  const onYourProgram = {
    demo: `${app}/demo/frameworks`,
    trial: `${app}/sign-up`,
  };

  server.registerTool(
    'frameworks_list',
    {
      title: 'List crosswalk frameworks',
      description:
        "List the compliance frameworks in Keel's open crosswalk dataset. Takes no arguments; needs no Keel account. " +
        'Returns {"frameworks":[{"key","name","controls","url"}]}, where "controls" is how many canonical controls in ' +
        'Keel\'s library map to that framework. It is not the framework\'s own requirement count. Pass a "key" to ' +
        'crosswalk_lookup or requirement_get.',
      inputSchema: z.strictObject({}),
      annotations: READ_ONLY,
    },
    () =>
      guarded(async () => {
        const { data } = await load();
        return text({
          frameworks: data.frameworks.map((f) => ({
            key: f.key,
            name: f.name,
            controls: data.controls.filter((c) => (c.crosswalks[f.key]?.length ?? 0) > 0).length,
            url: `${site}/frameworks/${f.key}/`,
          })),
          ...PUBLIC_DATASET_LICENSE,
          ...(data.provenance ? { dataset: data.provenance } : {}),
        });
      }),
  );

  server.registerTool(
    'crosswalk_lookup',
    {
      title: 'Look up a framework crosswalk',
      description:
        'Find the Keel controls that satisfy requirements in two compliance frameworks at once, so the work is done ' +
        'once and counts toward both. Needs no Keel account. "framework_a" and "framework_b" take a key from ' +
        'frameworks_list (e.g. "soc-2", "iso-27001"); a framework name also works. Returns "shared" (the number of ' +
        'shared controls), "controls" as [{"key","name","clausesA","clausesB"}] with the clause refs each control maps ' +
        'to on each side, "page" (the public crosswalk page for the pair) and "onYourProgram" (links to see the same ' +
        'mapping in a Keel workspace). Clause refs are written as Keel writes them; no clause text is returned. ' +
        'Use requirement_get to start from one clause instead.',
      inputSchema: z.strictObject({
        framework_a: z.string().min(1).max(100).describe('First framework key, e.g. "soc-2".'),
        framework_b: z.string().min(1).max(100).describe('Second framework key, e.g. "iso-27001".'),
      }),
      annotations: READ_ONLY,
    },
    ({ framework_a, framework_b }) =>
      guarded(async () => {
        const { data, resolve } = await load();
        const a = resolve(framework_a);
        if (!a) return unknown(data, framework_a);
        const b = resolve(framework_b);
        if (!b) return unknown(data, framework_b);
        if (a.key === b.key) return fail('Pick two different frameworks.');
        const controls = data.controls
          .filter(
            (c) => (c.crosswalks[a.key]?.length ?? 0) > 0 && (c.crosswalks[b.key]?.length ?? 0) > 0,
          )
          .map((c) => ({
            key: c.key,
            name: c.name,
            clausesA: c.crosswalks[a.key],
            clausesB: c.crosswalks[b.key],
          }));
        const pair = [a.key, b.key].sort().join('--');
        return text({
          frameworkA: a,
          frameworkB: b,
          shared: controls.length,
          controls,
          page: controls.length > 0 ? `${site}/crosswalk/${pair}/` : null,
          onYourProgram,
          ...PUBLIC_DATASET_LICENSE,
          ...(data.provenance ? { dataset: data.provenance } : {}),
        });
      }),
  );

  server.registerTool(
    'requirement_get',
    {
      title: 'Get the controls for a requirement',
      description:
        'Start from one requirement and find the Keel controls mapped to it, with every other framework clause each ' +
        'control also satisfies. Needs no Keel account. "framework" takes a key from frameworks_list; "clause" is ' +
        'the requirement ref as the framework writes it (e.g. "CC6.1" for SOC 2, "A.8.5" for ISO 27001, ' +
        '"164.312(a)(1)" for HIPAA). Returns "controls" as [{"key","name","description","alsoSatisfies"}], where ' +
        '"alsoSatisfies" maps each other framework key to its clause refs. When the clause has no mapped control, ' +
        '"controls" is empty and "nearby" lists refs in the dataset that start the same way. No clause text is returned.',
      inputSchema: z.strictObject({
        framework: z.string().min(1).max(100).describe('Framework key, e.g. "soc-2".'),
        clause: z.string().min(1).max(100).describe('Requirement ref, e.g. "CC6.1".'),
      }),
      annotations: READ_ONLY,
    },
    ({ framework, clause }) =>
      guarded(async () => {
        const { data, resolve } = await load();
        const f = resolve(framework);
        if (!f) return unknown(data, framework);
        const want = normRef(clause);
        const controls = data.controls
          .filter((c) => (c.crosswalks[f.key] ?? []).some((r) => normRef(r) === want))
          .map((c) => ({
            key: c.key,
            name: c.name,
            description: c.description,
            alsoSatisfies: Object.fromEntries(
              Object.entries(c.crosswalks).filter(([k, refs]) => k !== f.key && refs.length > 0),
            ),
          }));
        let nearby: string[] = [];
        if (controls.length === 0) {
          const refs = new Set<string>();
          for (const c of data.controls) for (const r of c.crosswalks[f.key] ?? []) refs.add(r);
          const stem = want.replace(/[^a-z0-9]+$/, '');
          nearby = [...refs]
            .filter((r) => stem && normRef(r).startsWith(stem))
            .sort()
            .slice(0, 25);
        }
        return text({
          framework: f,
          clause: clause.trim(),
          controls,
          ...(controls.length === 0 ? { nearby } : {}),
          frameworkPage: `${site}/frameworks/${f.key}/`,
          onYourProgram,
          ...PUBLIC_DATASET_LICENSE,
          ...(data.provenance ? { dataset: data.provenance } : {}),
        });
      }),
  );
}
