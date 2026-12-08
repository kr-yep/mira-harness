import test from 'node:test';
import assert from 'node:assert/strict';
import {workerResponseFields} from '../src/runtime/delegation/worker-context.ts';

test('collect results carry the response; compact mode previews only a large candidate',()=>{
  assert.deepEqual(workerResponseFields(undefined,true),{});
  const small='short answer',large='x'.repeat(6001);
  assert.deepEqual(workerResponseFields(small),{response:small});
  assert.deepEqual(workerResponseFields(small,true),{response:small});
  assert.deepEqual(workerResponseFields(large),{response:large});
  const compact=workerResponseFields(large,true);
  assert.equal('response' in compact,false);assert.equal(compact.responseHash,undefined);
  assert.equal(compact.responseChars,6001);assert.equal(compact.responsePreview,large.slice(0,1500));
  assert.match(compact.responseProtocol,/read_worker_result/);assert.doesNotMatch(compact.responseProtocol,/stage_worker_artifact/);
});
