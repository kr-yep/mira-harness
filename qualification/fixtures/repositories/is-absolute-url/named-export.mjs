import assert from 'node:assert/strict';
import defaultExport, {isAbsoluteUrl} from '/app/index.js';
assert.equal(isAbsoluteUrl,defaultExport,'Both exports must be the same function.');
assert.equal(isAbsoluteUrl('https://example.com'),true);
assert.equal(isAbsoluteUrl('javascript:alert(1)'),false);
assert.equal(isAbsoluteUrl('ftp://example.com',{httpOnly:false}),true);
console.log('Named export identity and options passed.');
