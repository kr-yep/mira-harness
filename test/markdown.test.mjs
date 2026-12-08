import test from 'node:test';
import assert from 'node:assert/strict';
import {Lexer} from 'marked';
import {createMarkdownRenderer} from '../web/markdown.js';
class Element{
 constructor(tag){this.tag=tag;this.children=[];this.attributes={};this.text='';}
 set textContent(text){this.text=String(text);this.children=[];}
 get textContent(){return this.text+this.children.map(c=>c.textContent).join('');}
 set innerHTML(_){throw Error('HTML insertion is forbidden');}
 append(...items){this.children.push(...items);}replaceChildren(...items){this.text='';this.children=items;}
 setAttribute(name,value){this.attributes[name]=value;}
}
function render(source,defaultView){const root=new Element('div');createMarkdownRenderer(Lexer)(root,source,{createElement:tag=>new Element(tag),defaultView});return root;}
function nodes(root,tag){return [root,...root.children.flatMap(child=>nodes(child))].filter(n=>!tag||n.tag===tag);}
test('renders structured prose, nested lists, reference links, quotes, tables and exact raw text',()=>{
 const text='# Result\n\n**Ready** and *checked*, with `npm test`.\n\n> A quoted source\n\n3. first\n   - nested\n4. second\n\n- [x] done\n- [ ] later\n\n| Name | Value |\n| --- | ---: |\n| count | 12 |\n\n[Source][s]\n\n[s]: https://example.com/notes\n';
 const root=render(text),body=root.children[0];
 assert.equal(nodes(body,'h3')[0].textContent,'Result');assert.equal(nodes(body,'strong')[0].textContent,'Ready');
 assert.equal(nodes(body,'code')[0].textContent,'npm test');assert.equal(nodes(body,'blockquote').length,1);
 assert.equal(nodes(body,'ol')[0].attributes.start,'3');assert.equal(nodes(body,'li').length,5);
 assert.equal(nodes(body,'th').length,2);assert.equal(nodes(body,'td')[1].className,'align-right');
 assert.deepEqual(nodes(body,'input').map(n=>[n.disabled,n.checked]),[[true,true],[true,false]]);
 const link=nodes(body,'a')[0];assert.equal(link.attributes.href,'https://example.com/notes');assert.equal(link.attributes.rel,'noopener noreferrer');
 assert.equal(root.children.length,1,'no 查看回覆原文 disclosure');
});
test('model markup never becomes active HTML; images do not auto-load and unsafe links stay text',()=>{
 const text='<script>alert(1)</script>\n\n<img src="https://evil.example/track" onerror="alert(1)">\n\n'
  +'[bad](javascript:alert%281%29) [local](file:///C:/secret) [data](data:text/html,test) '
  +'[credential](https://user:password@example.com) [relative](/api/logout)\n\n![diagram](https://example.com/diagram.png)\n\n'
  +'`<svg onload=alert(1)>`';
 const root=render(text),body=root.children[0];
 assert.equal(nodes(body,'script').length,0);assert.equal(nodes(body,'img').length,0);assert.equal(nodes(body,'svg').length,0);
 const anchors=nodes(body,'a');assert.equal(anchors.length,1);assert.equal(anchors[0].textContent,'圖片：diagram');
 assert.equal(anchors[0].attributes.href,'https://example.com/diagram.png');
 assert.ok(nodes(body).every(n=>Object.keys(n.attributes).every(key=>!key.startsWith('on'))));
 assert.match(body.textContent,/<script>alert\(1\)<\/script>/);
});
test('copy only copies displayed code, never executes it, and reports clipboard failure',async()=>{
 let copied;const source='```js\nconst value = "<tag>";\nconsole.log(value);\n```';
 const root=render(source,{navigator:{clipboard:{writeText:async value=>copied=value}}});
 const copy=nodes(root,'button')[0];await copy.onclick();assert.equal(copied,'const value = "<tag>";\nconsole.log(value);');assert.equal(copy.textContent,'已複製');
 const denied=nodes(render(source),'button')[0];await denied.onclick();assert.match(denied.textContent,/無法複製/);
});
test('large or deeply nested content remains available in full when formatting falls back',()=>{
 for(const source of ['x'.repeat(131073),'> '.repeat(80)+'nested']){
  const root=render(source);assert.match(root.children[0].className,/markdown-fallback/);
  assert.equal(root.children[0].children[0].textContent,source);assert.equal(root.children.length,1,'no source disclosure that repeats the shown text');
 }
});
test('plain text without markdown syntax shows no duplicate source disclosure',()=>{
 const root=render('你好，今天可以幫你整理筆記。');assert.equal(root.children.length,1);assert.equal(root.children[0].textContent,'你好，今天可以幫你整理筆記。');
});
test('entity decoding receives escaped text only and never unescaped model markup',()=>{
 const seen=[];class Parser{parseFromString(source){seen.push(source);return {body:{textContent:'decoded text'}};}}
 render('Hello &amp; &lt;img src=x onerror=alert(1)&gt;',{DOMParser:Parser});
 assert.ok(seen.length);for(const source of seen){assert.ok(source.startsWith('<!doctype html><body>'));assert.doesNotMatch(source.slice(21),/[<>]/);}
});
