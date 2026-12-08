import test from 'node:test';import assert from 'node:assert/strict';
import {toTaiwanTraditional as tw} from '../src/runtime/main/zh-tw.ts';

test('a Simplified line from the local Main becomes Taiwan Traditional', ()=>{
  // From run-02 a5 (2026-11-29): a whole Simplified line.
  const out=tw('好，「吃硬體」這點拆开讲：内存是门槛，模型参数要整个装进内存才能跑。');
  assert.equal(out,'好，「吃硬體」這點拆開講：記憶體是門檻，模型參數要整個裝進記憶體才能跑。');
  assert.equal(tw('7B 参数量的模型量化后大约 4GB，显存不够就跑不动'),'7B 參數量的模型量化後大約 4GB，顯示記憶體不夠就跑不動');
});

test('a single stray character is mapped without touching the rest', ()=>{
  // From run-02 g1: one Simplified character in a Traditional sentence.
  assert.equal(tw('那邊的內容我这边看不到'),'那邊的內容我這邊看不到');
  // From run-02 a3: 里 after a noun means 裡.
  assert.equal(tw('拿個例子：棋局里下了一步'),'拿個例子：棋局裡下了一步');
  // From run-03 f1: 几 before a measure word is 幾; 茶几 stays.
  assert.equal(tw('能幫你的事，大致這几種：'),'能幫你的事，大致這幾種：');
  assert.equal(tw('几乎每天都把書放在茶几上'),'幾乎每天都把書放在茶几上');
});

test('valid Traditional text is left alone', ()=>{
  for(const s of ['里長說公里數不對','干擾和乾淨的頭髮','皇后的著作','系統的參數','一隻後腳','斗六的伙食','范先生說云云','法律程序與物體質量',
    '村里長很強','心臟科的醫師','拮据的日子','這件事很複雜'])assert.equal(tw(s),s);
});

test('a one-to-many character is resolved from its context', ()=>{
  assert.equal(tw('他的头发很长'),'他的頭髮很長');
  assert.equal(tw('我这边很复杂'),'我這邊很複雜');
});

test('review 2026-11-29: Japanese lines, 台, a lone one-to-many character and place names', ()=>{
  assert.equal(tw('日本の大学で会議があります'),'日本の大学で会議があります');
  assert.equal(tw('这个台北的会议很重要'),'這個台北的會議很重要');
  assert.equal(tw('他的頭发很長'),'他的頭髮很長');
  assert.equal(tw('南投水里鄉'),'南投水里鄉');
  assert.equal(tw('山里的人家'),'山里的人家');
});

test('final review 2026-11-29: a mixed line with 发, a Chinese name with ・, one の', ()=>{
  assert.equal(tw('这是頭发'),'這是頭髮');
  assert.equal(tw('史蒂夫・乔布斯说这个产品很好'),'史蒂夫・喬布斯說這個產品很好');
  assert.equal(tw('我の这个想法'),'我の這個想法');
  assert.equal(tw('日本の大学で会議があります'),'日本の大学で会議があります');
});

test('code is never converted', ()=>{
  const s='看這段：\n```python\n# 这是注释\nprint("说")\n```\n還有 `这个` 變數';
  assert.equal(tw(s),s);
});

test('内存 and 显存 become Taiwan terms even when they are the only Simplified text on the line', ()=>{
  assert.equal(tw('内存不足'),'記憶體不足');
  assert.equal(tw('显存不足，先關遊戲'),'顯示記憶體不足，先關遊戲');
  assert.equal(tw('國內存款'),'國內存款');
  assert.equal(tw('至少 12GB 顯存'),'至少 12GB 顯示記憶體');
});

test('a single 两 in a Traditional line becomes 兩 (run-09 2026-11-30)', ()=>{
  assert.equal(tw('專題展示還有两項「尚待驗收」'),'專題展示還有兩項「尚待驗收」');
});

test('variant forms Taiwan never writes are fixed on clean lines, and 几 before 處 too; 茶几 stays (ablation 2026-12-01)',()=>{
  for(const [raw,want] of [['可能的情况是：那次談話發生在別的工作','可能的情況是：那次談話發生在別的工作'],
    ['模型越强越貴，強模型的價格可能差很多','模型越強越貴，強模型的價格可能差很多'],['你是剛起牀還是熬夜趕東西？','你是剛起床還是熬夜趕東西？'],
    ['几處容易看漏的都照逐字稿套','幾處容易看漏的都照逐字稿套'],['茶几下面有充電線','茶几下面有充電線'],['把杯子放在茶几上','把杯子放在茶几上']])
    assert.equal(tw(raw),want,raw);
});
