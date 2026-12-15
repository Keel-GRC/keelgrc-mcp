#!/usr/bin/env node
/**
 * The public crosswalk tools (D1217 a), against dist/ like the other tests. No network:
 * the dataset fetch is stubbed with a small fixture in the published file's shape.
 *
 * What it pins:
 *  - `createPublicMcpServer` offers exactly the three public tools, all read-only;
 *  - concurrent reads share a fetch, stale answers expire, and a failed fetch is retried;
 *  - crosswalk_lookup, requirement_get and frameworks_list answer from the data, accept
 *    names as well as keys, and return clause refs with no clause text.
 */
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { createPublicMcpServer, fromPublished } from '../dist/server.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

let failed = 0;
const must = (label, cond) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}`);
  if (!cond) failed++;
};

const PUBLISHED = {
  meta: {
    frameworks: [
      { key: 'soc-2', name: 'SOC 2' },
      { key: 'iso-27001', name: 'ISO/IEC 27001' },
      { key: 'hipaa', name: 'HIPAA' },
    ],
  },
  controls: [
    { key: 'mfa', name: 'Multi-factor authentication', description: 'MFA on every admin login.', crosswalks: { 'soc-2': ['CC6.1'], 'iso-27001': ['A.8.5'], hipaa: ['164.312(d)'] } },
    { key: 'backup', name: 'Backups', description: 'Tested backups.', crosswalks: { 'iso-27001': ['A.8.13'], hipaa: ['164.308(a)(7)(ii)(A)'] } },
    { key: 'policy', name: 'Security policy', description: 'A policy.', crosswalks: { 'soc-2': ['CC5.3'], 'iso-27001': ['5.2', 'A.5.1'], unknown: ['x'] } },
  ],
};

// Generate the same content digest as the public release generator.
function release(fixture) {
  const doc = structuredClone(fixture);
  delete doc.meta.version;
  doc.meta.controlCount = doc.controls.length;
  doc.meta.version = 'sha256-' + createHash('sha256').update(JSON.stringify(doc, null, 2) + '\n').digest('hex');
  return doc;
}
const first = structuredClone(PUBLISHED);
delete first.controls[2].crosswalks.unknown;
const initial = release(first);
let fetches = 0;
let failNext = true;
const fetchStub = async (url) => {
  fetches++;
  if (failNext) {
    failNext = false;
    return new Response('down', { status: 503 });
  }
  return Response.json(initial);
};

const { publishedDatasetSource } = await import('../dist/server.js');
const server = createPublicMcpServer({ version: '0.0.0-test', dataset: publishedDatasetSource({ fetch: fetchStub }) });
const [a, b] = InMemoryTransport.createLinkedPair();
const client = new Client({ name: 'public-test', version: '0' });
await Promise.all([server.connect(a), client.connect(b)]);

const tools = (await client.listTools()).tools;
must('exactly the three public tools', JSON.stringify(tools.map((t) => t.name).sort()) === JSON.stringify(['crosswalk_lookup', 'frameworks_list', 'requirement_get']));
must('all read-only and non-destructive', tools.every((t) => t.annotations?.readOnlyHint === true && t.annotations?.destructiveHint === false && t.title));
must('no fetch before the first call', fetches === 0);

const call = async (name, args) => {
  const r = await client.callTool({ name, arguments: args });
  return { isError: !!r.isError, text: r.content[0].text, json: r.isError ? null : JSON.parse(r.content[0].text) };
};

const down = await call('frameworks_list', {});
must('a failed dataset fetch is a tool error', down.isError && down.text.includes('503'));
const fl = await call('frameworks_list', {});
must('the next call retries and succeeds', !fl.isError && fl.json.frameworks.length === 3);
await call('frameworks_list', {});
must('the dataset is fetched once after it loads', fetches === 2);
must('frameworks_list counts controls per framework', fl.json.frameworks.find((f) => f.key === 'iso-27001').controls === 3);
must('frameworks_list carries the licence', fl.json.license === 'CC-BY-4.0');

const cw = await call('crosswalk_lookup', { framework_a: 'SOC 2', framework_b: 'iso-27001' });
must('crosswalk_lookup by name finds the shared controls', cw.json.shared === 2 && cw.json.controls.map((c) => c.key).join() === 'mfa,policy');
must('crosswalk_lookup links the sorted pair page', cw.json.page === 'https://keelgrc.com/crosswalk/iso-27001--soc-2/');
must('crosswalk_lookup returns refs on both sides', cw.json.controls[1].clausesB.join() === '5.2,A.5.1');
const none = await call('crosswalk_lookup', { framework_a: 'soc-2', framework_b: 'hipaa' });
must('a pair with one shared control', none.json.shared === 1);
const bad = await call('crosswalk_lookup', { framework_a: 'soc-3', framework_b: 'hipaa' });
must('an unknown framework is a tool error listing the keys', bad.isError && bad.text.includes('soc-2, iso-27001, hipaa'));

const rg = await call('requirement_get', { framework: 'iso-27001', clause: 'a.8.5' });
must('requirement_get matches refs case-insensitively', rg.json.controls.length === 1 && rg.json.controls[0].key === 'mfa');
must('alsoSatisfies lists the other frameworks only', JSON.stringify(Object.keys(rg.json.controls[0].alsoSatisfies)) === JSON.stringify(['soc-2', 'hipaa']));
const near = await call('requirement_get', { framework: 'iso-27001', clause: 'A.8' });
must('a partial ref returns nearby refs', near.json.controls.length === 0 && near.json.nearby.join() === 'A.8.13,A.8.5');

must('fromPublished drops a crosswalk to an unlisted framework', !('unknown' in fromPublished(PUBLISHED).controls[2].crosswalks));
let threw = false;
try {
  fromPublished({ meta: { frameworks: [] }, controls: [] });
} catch {
  threw = true;
}
must('fromPublished refuses an empty dataset', threw);

for (const result of [fl, cw, rg]) {
  assert.equal(result.json.dataset?.version, initial.meta.version);
  assert.equal(result.json.dataset.origin, 'published');
  assert.equal(result.json.dataset.stale, false);
  assert.ok(Number.isFinite(Date.parse(result.json.dataset.retrievedAt)));
  assert.equal(result.json.source, 'https://keelgrc.com/open-source/');
  assert.equal(result.json.license, 'CC-BY-4.0');
  assert.ok(result.json.attribution.includes('NorthStar'));
}
const unversioned = publishedDatasetSource({ fetch: async () => Response.json(first) });
await assert.rejects(unversioned(), /missing dataset version/);
const legacy = publishedDatasetSource({ url: 'https://example.com/data', fetch: async () => Response.json(PUBLISHED) });
const custom = await legacy();
assert.equal(custom.provenance.origin, 'custom');
assert.equal(custom.controls.length, PUBLISHED.controls.length);
assert.equal('unknown' in custom.controls[2].crosswalks, false);
const hour = 3_600_000;
let clock = Date.UTC(2026, 0, 1);
let count = 0;
let payload = initial;
const source = publishedDatasetSource({
  now: () => clock,
  fetch: async () => { count++; return Response.json(payload); },
});
const loaded = await Promise.all([source(), source()]);
assert.equal(count, 1);
clock += hour - 1;
await source();
assert.equal(count, 1);
clock++;
const changed = structuredClone(first);
changed.controls[0].name = 'Second release';
payload = release(changed);
const [updated, concurrent] = await Promise.all([source(), source()]);
assert.equal(count, 2);
assert.equal(updated.provenance.version, payload.meta.version);
assert.equal(updated.controls[0].name, 'Second release');
assert.deepEqual(updated, concurrent);
assert.equal(loaded[0].provenance.version, initial.meta.version);
const savedAt = clock;
const corrupt = structuredClone(initial);
corrupt.controls[0].name = 'Unverified';
for (const invalid of [first, corrupt, release({ ...first, controls: [] }), release(PUBLISHED)]) {
  clock += hour;
  payload = invalid;
  const stale = await source();
  assert.equal(stale.provenance.stale, true);
  assert.equal(stale.provenance.retrievedAt, new Date(savedAt).toISOString());
  assert.equal(stale.provenance.version, updated.provenance.version);
  assert.equal(stale.controls[0].name, 'Second release');
}
// The stale marker and the hard cutoff must reach actual MCP responses too.
const fallbackServer = createPublicMcpServer({ version: '0.0.0-test', dataset: source });
const [caller, responder] = InMemoryTransport.createLinkedPair();
const reader = new Client({ name: 'fallback-test', version: '1.0.0' });
await fallbackServer.connect(responder);
await reader.connect(caller);
const list = () => reader.callTool({ name: 'frameworks_list', arguments: {} });
const warning = JSON.parse((await list()).content[0].text);
assert.equal(warning.dataset.stale, true);
assert.equal(warning.dataset.version, updated.provenance.version);
clock = savedAt + 24 * hour;
assert.equal((await list()).isError, true);
await reader.close();
await fallbackServer.close();
await assert.rejects(source(), /unavailable/i);
payload = initial;
assert.equal((await source()).provenance.stale, false);
let timedOut = false;
const timed = publishedDatasetSource({
  timeoutMs: 10,
  fetch: async (_, { signal }) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => { timedOut = true; reject(signal.reason); });
  }),
});
await assert.rejects(timed(), /timeout|timed out/i);
assert.equal(timedOut, true);
console.log('PASS  version, refresh, invalid payloads, stale deadline, concurrency, timeout and recovery');

if (failed) {
  console.error(`\n${failed} check(s) failed`);
  process.exit(1);
}
console.log('\npublic tools: all checks passed');
