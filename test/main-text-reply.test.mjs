import {fauxText} from '@earendil-works/pi-ai';
import {test,assert,fauxAssistantMessage,call,lastResult,setup} from './main.shared.mjs';

test('a reply without a tool call ends the turn and is delivered as answered, minus leading blank space',async t=>{
 const text='  早安！今天可以幫你：\n\n1. 整理筆記\n2. 查資料  ';
 const f=await setup(t,[c=>{assert.ok(!JSON.stringify(c).includes('finish_turn'));return fauxAssistantMessage(text);}]);
 const outcome=await f.main.run('one','你好');
 assert.deepEqual(outcome,{state:'answered',message:text.trimStart()});
 assert.equal(f.main.status().active.finished,true);
 await f.reopen();assert.deepEqual(await f.main.run('one','你好'),{state:'answered',message:text.trimStart()});assert.equal(f.faux.state.callCount,1);
});

test('tool rounds continue until the model answers in text; that text is the reply',async t=>{
 const f=await setup(t,[call('read_context',{id:'source',maxLines:1}),
  c=>{assert.equal(lastResult(c).text,'current requirement: red');return fauxAssistantMessage('The requirement is red.');}]);
 assert.deepEqual(await f.main.run('one','read the requirement'),{state:'answered',message:'The requirement is red.'});
 assert.equal(f.faux.state.callCount,2);
});

test('only the text parts of the final message form the reply, and an empty reply is not an answer',async t=>{
 const f=await setup(t,[fauxAssistantMessage([{type:'thinking',thinking:'private plan'},fauxText('Part one. '),fauxText('Part two.')]),
  fauxAssistantMessage('   ')]);
 assert.deepEqual(await f.main.run('one','hello'),{state:'answered',message:'Part one. Part two.'});
 const second=await f.main.run('two','again');
 assert.equal(second.state,'blocked');assert.equal(second.recovery.reason,'not-delivered');
});

test('a waiting question is an ordinary answered reply',async t=>{
 const f=await setup(t,[fauxAssistantMessage('Which file should I edit?')]);
 const outcome=await f.main.run('one','edit the file');
 assert.equal(outcome.state,'answered');assert.equal(outcome.message,'Which file should I edit?');
});
