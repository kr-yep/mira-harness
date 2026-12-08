// Host-authored bounded-output canary. No private data.
const fs = require('node:fs');
const bytes = Buffer.alloc(4096, 65);
while (true) fs.writeSync(1, bytes);
