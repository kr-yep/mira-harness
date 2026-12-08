// TRUSTED startup only: read-only owner files, literal imports, no Node startup
// options inherited. No fixture code runs until native lockdown AND host release.
require('./lockdown.node');
const fs = require('node:fs');
const fixture = process.argv[2];
if (!['basic', 'loop', 'output'].includes(fixture)) process.exit(2);
const go = Buffer.alloc(1);
if (fs.readSync(0, go, 0, 1, null) !== 1 || go[0] !== 71) process.exit(2);
process.argv.splice(2, 1);
require(`./probe-${fixture}.cjs`);
