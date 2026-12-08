// One fixed public metadata GET. No model calls, auth reads or resource grants.
import { mkdir, readFile, writeFile, rename, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { AA_EFFORT_URL, parseAaEffortObservation } from '../src/catalog/aa-effort-prior.mjs';
import { fetchMetadata } from '../src/catalog/metadata.mjs';

const html = await fetchMetadata(AA_EFFORT_URL);
const observation = parseAaEffortObservation(html);
const runtime = new URL('../.runtime/aa-sources/', import.meta.url);
await mkdir(runtime, { recursive: true });
const source = new URL(`${observation.sourceHash}.html`, runtime);
try { await writeFile(source, html, { flag: 'wx' }); }
catch (error) {
  if (error.code !== 'EEXIST' || await readFile(source, 'utf8') !== html) throw error;
}
const temporary = new URL(`${randomUUID()}.json`, runtime);
try {
  await writeFile(temporary, `${JSON.stringify(observation, null, 2)}\n`, { flag: 'wx' });
  await rename(temporary, new URL('../data/aa-gpt6-efforts.json', import.meta.url));
} finally { await rm(temporary, { force: true }); }
console.log(JSON.stringify({ source: observation.source, observedAt: observation.observedAt,
  benchmarkVersion: observation.benchmarkVersion, variants: observation.variants,
  status: 'public-effort-prior-not-matched-configuration-evidence' }, null, 2));
