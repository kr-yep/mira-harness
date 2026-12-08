import test from 'node:test';
import assert from 'node:assert/strict';
import {minimizedWorkerPacket} from '../src/runtime/delegation/worker-egress.ts';
const policy={mode:'minimized-task-context',blockedTerms:['private-project-name']};
const packet=content=>({model:'example/free:free',upstream:'example',messages:[{role:'user',content}]});
test('minimized packets preserve ordinary code tasks and reject known private identifiers and credentials',()=>{
 assert.equal(minimizedWorkerPacket(policy,packet('Implement a pure function that sorts a list without mutating its input.')),true);
 for(const body of ['contact user@example.com','C:/Users/Person/private.txt','/home/person/private','private-project-name',
  'sk-or-v1-abcdefghijklmnop','Authorization: Bearer abcdefghijklmnop','password=abcdefghijklmnop'])
  assert.equal(minimizedWorkerPacket(policy,packet(body)),false,body);
 assert.equal(minimizedWorkerPacket(policy,{messages:[{role:'system',content:'private history'}]}),false);
 assert.throws(()=>minimizedWorkerPacket({mode:'all',blockedTerms:[]},packet('x')),/policy/);
});
