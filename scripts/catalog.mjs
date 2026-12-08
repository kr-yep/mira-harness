import { statusWorkbench, syncWorkbench, previewWorkbench } from '../src/catalog/workbench.mjs';

const [command = 'status', argument, ...rest] = process.argv.slice(2);
try {
  if (rest.length || (command !== 'preview' && argument)) throw new Error('invalid arguments');
  let result;
  if (command === 'status') result = await statusWorkbench(process.cwd());
  else if (command === 'refresh') result = await syncWorkbench(process.cwd());
  else if (command === 'preview') result = await previewWorkbench(process.cwd(), { dataClass: argument ?? 'public' });
  else throw new Error('invalid command');
  console.log(JSON.stringify(result, null, 2));
} catch {
  console.error('Catalog operation failed. Use: node scripts/catalog.mjs status|refresh|preview [public|private]. No inference request was sent.');
  process.exitCode = 1;
}
