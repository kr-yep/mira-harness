import fs from 'node:fs';
import {manageHost} from '../../scripts/host.mjs';
const [config,access,receipt]=process.argv.slice(2);
const result=await manageHost('start',['--config',config,'--access-file',access,'--port','0']);
fs.writeFileSync(receipt,JSON.stringify(result));
setInterval(()=>{},1000); // Test owns and kills this launcher Job after the ready receipt.
