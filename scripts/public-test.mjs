#!/usr/bin/env node
/**
 * The public crosswalk tools (D1217 a), against dist/ like the other tests. No network:
 * the dataset fetch is stubbed with a small fixture in the published file's shape.
 *
 * What it pins:
 *  - `createPublicMcpServer` offers exactly the three public tools, all read-only;
 *  - the dataset is fetched once, on first use, and a failed fetch is retried;
 *  - crosswalk_lookup, requirement_get and frameworks_list answer from the data, accept
 *    names as well as keys, and return clause refs with no clause text.
 */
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

let fetches = 0;
let failNext = true;
const fetchStub = async (url) => {
  fetches++;
  if (failNext) {
    failNext = false;
    return new Response('down', { status: 503 });
  }
  return Response.json(PUBLISHED);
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

if (failed) {
  console.error(`\n${failed} check(s) failed`);
  process.exit(1);
}
console.log('\npublic tools: all checks passed');
