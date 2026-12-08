import test from 'node:test';
import assert from 'node:assert/strict';
import {conversationTitle as title} from '../src/runtime/main/service-inbox.ts';

test('automatic titles drop greetings and requests and keep the first sentence',()=>{
  assert.equal(title('嗨 Mira，可以請你幫我整理週三的會議紀錄嗎？內容在附件裡。'),'整理週三的會議紀錄');
  assert.equal(title('你覺得這個題目可以做嗎'),'你覺得這個題目可以做');
  assert.equal(title('幫我記住：我週三下午有專題會議'),'記住：我週三下午有專題會議');
  assert.equal(title('你好！今天好累。想聊聊研究的方向'),'今天好累');
  assert.equal(title('  論文\n整理  '),'論文 整理');
});

test('final review 2026-11-29: prefixes never cut a word apart',()=>{
  for(const s of ['hiking trip plan','history of rome','Miracle on 34th street','請假要怎麼申請','那斯達克今天跌了','你好像說過要交報告','可以吃的東西有哪些'])
    assert.equal(title(s),s);
  assert.equal(title('Hi Mira, 幫我看一下這段'),'看一下這段');
  assert.equal(title('那，我們來規劃行程'),'我們來規劃行程');
});

test('automatic titles stay short and never come out empty',()=>{
  assert.equal(title('我想要把這學期所有的作業、報告和期末專題的進度全部重新排一次時間表'),'我想要把這學期所有的作業、報告和期末專題的進度…');
  assert.equal(title('嗨'),'嗨');
  assert.equal(title('\x01'),'新對話');
  assert.equal(title('好。'),'好');
});
