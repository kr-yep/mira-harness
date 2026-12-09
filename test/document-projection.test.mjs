import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {projectDoclingDocument} from '../src/runtime/documents/document-projection.ts';
const hash='a'.repeat(64),other='b'.repeat(64);
const box=()=>({l:1,t:5,r:5,b:1,coord_origin:'BOTTOMLEFT'});
const prov=(page=4,charspan=[0,0],bbox=box())=>({page_no:page,bbox,charspan});
function fixture(){return {doc:{schema_name:'DoclingDocument',version:'1.10.0',name:'synthetic',body:{self_ref:'#/body',children:[]},pages:{4:{page_no:4,size:{width:612,height:792}}},texts:[],pictures:[],tables:[]},
 context:{sourceHash:hash,bundleHash:hash,pages:[4],assets:[],limits:{maxPages:5,maxElements:100,maxTextBytes:10000,maxImagePixels:1000000}}};}
const text=(i,value,provenance=[prov(4,[0,Array.from(value).length])])=>({self_ref:`#/texts/${i}`,label:'text',text:value,prov:provenance});
const canonical=value=>value===null||typeof value!=='object'?JSON.stringify(value):Array.isArray(value)?'['+value.map(canonical).join(',')+']':'{'+Object.keys(value).sort().map(k=>JSON.stringify(k)+':'+canonical(value[k])).join(',')+'}';
function assertHash(value){const {projectionHash,...body}=value;assert.equal(projectionHash,createHash('sha256').update(canonical(body)).digest('hex'));}

test('52 synthetic source elements can legitimately yield 53 distinct provenance fragments',()=>{
 const {doc,context}=fixture();doc.texts=Array.from({length:52},(_,i)=>text(i,'x'));
 doc.texts[0]=text(0,'xy',[prov(4,[0,1]),prov(4,[1,2])]);doc.texts[43]={self_ref:'#/texts/43',label:'formula',text:'',prov:[prov()]};
 const result=projectDoclingDocument(doc,context);assert.equal(doc.texts.length,52);assert.equal(result.pages[0].texts.length,53);
 assert.deepEqual(result.issues,[{elementId:'#/texts/43',kind:'empty-extracted-text',pageNos:[4]}]);assert.equal(result.contentVerified,false);assert.equal(result.status,'converted_unverified');assertHash(result);
});
test('empty extracted formula retains bbox and zero span; unmapped empty text reports issue too',()=>{
 const {doc,context}=fixture();doc.texts=[{self_ref:'#/texts/0',label:'formula',text:'',prov:[prov()]},text(1,'',[])];
 const result=projectDoclingDocument(doc,context);assert.deepEqual(result.pages[0].texts[0].charspan,[0,0]);assert.deepEqual(result.pages[0].texts[0].bbox,box());
 assert.equal(result.unmapped[0].text,'');assert.deepEqual(result.issues.map(i=>i.pageNos),[[4],[]]);
 for(const span of [[1,1],[-1,0],[0,1],[1,0],null,undefined]){const f=fixture();f.doc.texts=[{self_ref:'#/texts/0',label:'formula',text:'',prov:[prov(4,span)]}];
  if(span===undefined)delete f.doc.texts[0].prov[0].charspan;assert.throws(()=>projectDoclingDocument(f.doc,f.context),/charspan|JSON/);}
});
test('Unicode codepoint spans on nonconsecutive original pages, no implicit reading order/page labels',()=>{
 const {doc,context}=fixture();context.pages=[2,7];doc.pages={2:{page_no:2,size:{width:10,height:20},page_label:'99'},7:{page_no:7,size:{width:10,height:20},page_label:'1'}};
 doc.texts=[text(0,' A😀中 B ',[prov(2,[0,3]),prov(7,[3,7])]),text(1,'unmapped',[])];
 const result=projectDoclingDocument(doc,context);assert.deepEqual(result.pages.map(p=>p.pageNo),[2,7]);assert.equal(result.pages[0].texts[0].text,' A😀');assert.equal(result.pages[1].texts[0].text,'中 B ');
 assert.deepEqual(result.unmapped,[{elementId:'#/texts/1',kind:'text',text:'unmapped',representation:'text-unverified'}]);assertHash(result);
});
test('table data clone does not alias caller, canonical hash includes parent/bundle identity',()=>{
 const {doc,context}=fixture();doc.tables=[{self_ref:'#/tables/0',label:'table',data:{cells:['original',{text:'data'}]},prov:[prov()]}];
 const result=projectDoclingDocument(doc,context),before=JSON.stringify(result);doc.tables[0].data.cells[1].text='changed';assert.equal(JSON.stringify(result),before);assertHash(result);
 const f=fixture();assert.notEqual(projectDoclingDocument(f.doc,f.context).projectionHash,projectDoclingDocument(f.doc,{...f.context,sourceHash:other}).projectionHash);
 assert.notEqual(projectDoclingDocument(f.doc,f.context).projectionHash,projectDoclingDocument(f.doc,{...f.context,bundleHash:other}).projectionHash);
 assert.deepEqual(projectDoclingDocument(f.doc,f.context),projectDoclingDocument(f.doc,f.context));
});
test('PNG metadata uses pure host URI mapping, full-page missing image remains null',()=>{
 const {doc,context}=fixture(),asset={uri:'file:///C:/private/figure.png',path:'assets/figure.png',sha256:hash,bytes:123,width:2,height:3};context.assets=[asset];
 doc.texts=[text(0,'caption')];doc.pictures=[{self_ref:'#/pictures/0',label:'picture',image:{mimetype:'image/png',size:{width:2,height:3},uri:asset.uri,dpi:72},captions:[{$ref:'#/texts/0'}],prov:[prov()]}];
 const result=projectDoclingDocument(doc,context);assert.equal(result.pages[0].image,null);assert.deepEqual(result.pages[0].pictures[0].image,asset);assert.deepEqual(result.pages[0].pictures[0].captions,['#/texts/0']);
 asset.path='changed.png';assert.equal(result.pages[0].pictures[0].image.path,'assets/figure.png');assertHash(result);
});
test('four independent coordinator boundaries retained: empty gap, C1 path, nontext spans, table mutation',()=>{
 for(const kind of ['pictures','tables'])for(const span of [[-1,0],[2,1],null]){const f=fixture();f.doc[kind]=[{self_ref:`#/${kind}/0`,label:kind,prov:[prov(4,span)]}];assert.throws(()=>projectDoclingDocument(f.doc,f.context),/charspan/);}
 const f=fixture();f.context.assets=[{uri:'urn:asset',path:'bad\u0085.png',sha256:hash,bytes:10,width:1,height:1}];assert.throws(()=>projectDoclingDocument(f.doc,f.context),/path/);
});
test('schema, exact physical pages, selfrefs, caption refs, bounds and duplicate provenance reject',()=>{
 const mutations=[f=>f.doc.version='future',f=>f.doc.pages[4].page_no=1,f=>f.doc.pages[7]={page_no:7,size:{width:1,height:1}},f=>f.context.pages=[4,4],f=>f.context.pages=[0],
  f=>f.doc.texts=[{...text(0,'x'),self_ref:'#/texts/99'}],f=>f.doc.texts=[text(0,'x',[prov(7,[0,1])])],f=>f.doc.texts=[text(0,'x',[prov(4,[0,2])])],
  f=>f.doc.texts=[text(0,'x',[prov(4,[0,1],{...box(),t:0})])],f=>f.doc.texts=[text(0,'x',[prov(4,[0,1],{...box(),coord_origin:['TOPLEFT']})])],
  f=>f.doc.texts=[text(0,'x',[prov(4,[0,1]),prov(4,[0,1])])],
  f=>f.doc.pictures=[{self_ref:'#/pictures/0',label:'picture',captions:[{$ref:'#/texts/99'}],prov:[prov()]}]];
 for(const change of mutations){const f=fixture();change(f);assert.throws(()=>projectDoclingDocument(f.doc,f.context));}
});
test('asset paths, mapping conflicts, dimensions and overflow-safe pixel checks reject',()=>{
 const valid={uri:'urn:asset',path:'assets/a.png',sha256:hash,bytes:10,width:1,height:1};
 for(const path of ['/a.png','../a.png','assets//a.png','C:/a.png','a\\b.png','bad\u007f.png','bad\u009f.png']){const f=fixture();f.context.assets=[{...valid,path}];assert.throws(()=>projectDoclingDocument(f.doc,f.context));}
 for(const bad of [{...valid,bytes:0},{...valid,width:Number.MAX_SAFE_INTEGER,height:2},{...valid,sha256:'X'.repeat(64)}]){const f=fixture();f.context.assets=[bad];assert.throws(()=>projectDoclingDocument(f.doc,f.context));}
 const f=fixture();f.context.assets=[valid,{...valid,sha256:other}];assert.throws(()=>projectDoclingDocument(f.doc,f.context),/alias/);
 const g=fixture();g.doc.pages[4].image={uri:'unmapped',mimetype:'image/png',size:{width:1,height:1}};assert.throws(()=>projectDoclingDocument(g.doc,g.context),/URI/);
});
test('exact context/limit/asset shapes and safe JSON reject sparse/accessor/symbol/toJSON/odd prototype without getter calls',()=>{
 let accessed=0;
 const cases=[f=>f.context.extra=true,f=>f.context.limits.extra=1,f=>f.context.assets=[{uri:'u',path:'a.png',sha256:hash,bytes:1,width:1,height:1,extra:1}],
  f=>{f.doc.texts=new Array(2);},f=>{f.doc.texts.extra='x';},f=>{f.doc.texts[Symbol('x')]='x';},f=>f.doc.body={toJSON:'not allowed'},
  f=>f.doc.body=Object.create({foreign:true}),f=>{Object.defineProperty(f.context.limits,'maxPages',{get(){accessed++;return 5;},enumerable:true});},
  f=>{Object.defineProperty(f.doc,'texts',{get(){accessed++;return [];},enumerable:true});},f=>{f.doc.texts=[text(0,'x')];Object.defineProperty(f.doc.texts,'0',{get(){accessed++;return text(0,'x');},enumerable:true});},
  f=>f.doc.body={value:NaN},f=>{f.doc.body={};f.doc.body.loop=f.doc.body;},f=>f.doc.body=new Proxy({},{getPrototypeOf(){accessed++;return Object.prototype;}})];
 for(const change of cases){const f=fixture();change(f);assert.throws(()=>projectDoclingDocument(f.doc,f.context));}assert.equal(accessed,0);
});
test('tiny valid profile admits empty document; source/table/node/depth budgets reject before copies',()=>{
 const f=fixture();f.context.limits={maxPages:1,maxElements:1,maxTextBytes:1,maxImagePixels:1};assert.equal(projectDoclingDocument(f.doc,f.context).pages.length,1);
 const g=fixture();g.context.limits.maxTextBytes=2;g.doc.texts=[text(0,'large')];assert.throws(()=>projectDoclingDocument(g.doc,g.context),/byte/);
 const h=fixture();h.context.limits.maxTextBytes=2;h.doc.tables=[{self_ref:'#/tables/0',label:'table',data:{cells:['large']},prov:[prov()]}];assert.throws(()=>projectDoclingDocument(h.doc,h.context),/budget/);
 const i=fixture();i.context.limits={maxPages:1,maxElements:1,maxTextBytes:1,maxImagePixels:1};i.doc.body={rows:Array(500).fill(0)};assert.throws(()=>projectDoclingDocument(i.doc,i.context),/node/);
 const j=fixture();let chain=j.doc.body;for(let k=0;k<70;k++){chain.child={};chain=chain.child;}assert.throws(()=>projectDoclingDocument(j.doc,j.context),/depth/);
});
test('actual serialized row budget limits repeated long asset metadata before appending',()=>{
 const f=fixture(),uri='u'.repeat(400),path='a'.repeat(400)+'.png';f.context.limits={maxPages:1,maxElements:1,maxTextBytes:1,maxImagePixels:1};
 f.context.assets=[{uri,path,sha256:hash,bytes:1,width:1,height:1}];f.doc.pictures=[{self_ref:'#/pictures/0',label:'x'.repeat(1000),image:{uri,mimetype:'image/png',size:{width:1,height:1}},
  prov:[prov(),prov(4,[0,1],{...box(),l:2}),prov(4,[0,2],{...box(),l:3})]}];
 assert.throws(()=>projectDoclingDocument(f.doc,f.context),/serialized row/);
});
test('different nontext provenance spans stay distinct and unmapped table/picture are disclosed',()=>{
 const f=fixture();f.doc.pictures=[{self_ref:'#/pictures/0',label:'picture',prov:[prov(4,[0,0]),prov(4,[0,1])]}, {self_ref:'#/pictures/1',label:'picture',prov:[]}];
 f.doc.tables=[{self_ref:'#/tables/0',label:'table',data:{cells:[]},prov:[]}];const r=projectDoclingDocument(f.doc,f.context);
 assert.equal(r.pages[0].pictures.length,2);assert.deepEqual(r.unmapped.map(e=>e.kind),['picture','table']);
});
test('Docling empty sanitized formula with orig75 preserves original span and two explicit gaps',()=>{
 const f=fixture(),original='x'.repeat(75);f.doc.texts=[{self_ref:'#/texts/0',label:'formula',orig:original,text:'',prov:[prov(4,[0,75])]}];
 const result=projectDoclingDocument(f.doc,f.context),row=result.pages[0].texts[0];
 assert.equal(row.text,original);assert.deepEqual(row.charspan,[0,75]);assert.deepEqual(row.bbox,box());assert.equal(row.representation,'orig-unverified');
 assert.deepEqual(result.issues.map(i=>i.kind),['empty-extracted-text','text-representation-differs']);
 assert.deepEqual(result.alternateTexts,[{elementId:'#/texts/0',originalText:original,sanitizedText:'',spanBasis:'orig',pageNos:[4]}]);assertHash(result);
});
test('enrichment much longer or Unicode changed uses orig spans on nonconsecutive pages without offset mapping',()=>{
 for(const sanitized of ['\\frac{much-longer-than-original}{formula}', 'X😀 changed-normalization']){
  const f=fixture(),original='A😀中B';f.context.pages=[2,7];f.doc.pages={2:{page_no:2,size:{width:10,height:20}},7:{page_no:7,size:{width:10,height:20}}};
  f.doc.texts=[{self_ref:'#/texts/0',label:'formula',orig:original,text:sanitized,prov:[prov(2,[0,2]),prov(7,[2,4])]}];
  const r=projectDoclingDocument(f.doc,f.context);assert.deepEqual(r.pages.map(p=>p.texts[0].text),['A😀','中B']);
  assert.ok(r.pages.every(p=>p.texts[0].representation==='orig-unverified'));assert.equal(r.alternateTexts.length,1);assert.equal(r.alternateTexts[0].sanitizedText,sanitized);assert.deepEqual(r.alternateTexts[0].pageNos,[2,7]);assertHash(r);
 }
});
test('orig present must be string; its codepoint bounds apply even when sanitized text would fit',()=>{
 for(const orig of [null,42,{},undefined]){const f=fixture();f.doc.texts=[{...text(0,'long'),orig}];assert.throws(()=>projectDoclingDocument(f.doc,f.context),/original|JSON/);}
 const f=fixture();f.doc.texts=[{...text(0,'long sanitized'),orig:'x'}];assert.throws(()=>projectDoclingDocument(f.doc,f.context),/charspan/);
 const g=fixture();g.doc.texts=[{...text(0,'same'),orig:'same'}];const r=projectDoclingDocument(g.doc,g.context);assert.equal(r.pages[0].texts[0].representation,'text-unverified');assert.deepEqual(r.alternateTexts,[]);
});
test('orig plus unequal sanitized budgets and unmapped alternates are preserved once, never clipped',()=>{
 const f=fixture();f.doc.texts=[{self_ref:'#/texts/0',label:'formula',orig:'original',text:'',prov:[]}];const r=projectDoclingDocument(f.doc,f.context);
 assert.equal(r.unmapped[0].text,'original');assert.equal(r.unmapped[0].representation,'orig-unverified');assert.deepEqual(r.alternateTexts[0].pageNos,[]);assert.equal(r.issues.length,2);
 const g=fixture();g.context.limits.maxTextBytes=5;g.doc.texts=[{...text(0,'abc',[prov(4,[0,3])]),orig:'xyz'}];assert.throws(()=>projectDoclingDocument(g.doc,g.context),/original text byte cap/);
 const h=fixture();h.context.limits.maxTextBytes=3;h.doc.texts=[{...text(0,'abc'),orig:'abc'}];assert.equal(projectDoclingDocument(h.doc,h.context).alternateTexts.length,0);
});
