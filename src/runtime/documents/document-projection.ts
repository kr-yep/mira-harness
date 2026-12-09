import { createHash } from 'node:crypto';
import {types} from 'node:util';

export interface Asset {
  uri: string;
  path: string;
  sha256: string;
  bytes: number;
  width: number;
  height: number;
}

export interface Limits {
  maxPages: number;
  maxElements: number;
  maxTextBytes: number;
  maxImagePixels: number;
}

export interface ProjectionContext {
  sourceHash: string;
  bundleHash: string;
  pages: number[];
  assets: Asset[];
  limits: Limits;
}

export interface BoundingBox {
  l: number;
  t: number;
  r: number;
  b: number;
  coord_origin: 'TOPLEFT' | 'BOTTOMLEFT';
}

export interface ProjectedText {
  elementId: string;
  label: string;
  text: string;
  charspan: [number, number];
  bbox: BoundingBox;
  representation:'text-unverified'|'orig-unverified';
}

export interface ProjectedPicture {
  elementId: string;
  label: string;
  image: Asset | null;
  bbox: BoundingBox;
  captions: string[];
}

export interface ProjectedTable {
  elementId: string;
  label: string;
  bbox: BoundingBox;
  data: unknown;
}

export interface ProjectedPage {
  pageNo: number;
  width: number;
  height: number;
  image: Asset | null;
  texts: ProjectedText[];
  pictures: ProjectedPicture[];
  tables: ProjectedTable[];
}

export interface UnmappedElement {
  elementId: string;
  kind: 'text' | 'picture' | 'table';
  text?: string;
  representation?:'text-unverified'|'orig-unverified';
}

export interface ProjectionIssue {
  elementId: string;
  kind: 'empty-extracted-text'|'text-representation-differs';
  pageNos: number[];
}
export interface AlternateText {elementId:string;originalText:string;sanitizedText:string;spanBasis:'orig';pageNos:number[]}

export interface ProjectedDocument {
  schema: 'mira-docling-projection-v1';
  status: 'converted_unverified';
  contentVerified: false;
  sourceHash: string;
  bundleHash: string;
  pages: ProjectedPage[];
  unmapped: UnmappedElement[];
  issues: ProjectionIssue[];
  alternateTexts:AlternateText[];
  projectionHash: string;
}

type RecordValue=Record<string,unknown>;
const bytes=(value:string)=>Buffer.byteLength(value,'utf8');
const positive=(value:unknown):value is number=>typeof value==='number'&&Number.isSafeInteger(value)&&value>0;
const hex=(value:unknown):value is string=>typeof value==='string'&&/^[0-9a-f]{64}$/.test(value);
function validateRecord(value:unknown,keys?:string[]):RecordValue{
  if(!value||typeof value!=='object'||types.isProxy(value)||Array.isArray(value)||![Object.prototype,null].includes(Object.getPrototypeOf(value)))throw Error('unsafe JSON object/prototype');
  const own=Reflect.ownKeys(value);
  if(own.some(key=>typeof key!=='string'||key==='toJSON')||keys&&(own.length!==keys.length||own.some(key=>!keys.includes(String(key)))))throw Error('unexpected JSON object fields');
  for(const key of own){const d=Object.getOwnPropertyDescriptor(value,key)!;if(d.get||d.set||!d.enumerable)throw Error('unsafe JSON accessor/field');}
  return value as RecordValue;
}
/** Schema checks on objects already accepted by validateJson. */
function record(value:unknown,keys?:string[]):RecordValue{
  if(!value||typeof value!=='object'||Array.isArray(value))throw Error('unsafe JSON object/prototype');
  if(keys&&(Object.keys(value).length!==keys.length||keys.some(key=>!Object.hasOwn(value,key))))throw Error('unexpected JSON object fields');
  return value as RecordValue;
}
function finiteBudget(value:number):number{if(!Number.isSafeInteger(value)||value<1)throw Error('profile-derived budget arithmetic overflow');return value;}

/** No fixed prewalk: node/string work is derived from the already validated host
 * profile. 64 is a recursion-stack safety ceiling, not an optimal document size. */
function validateJson(values:unknown[],limits:Limits,outputCap:number):void{
  const nodeCap=finiteBudget(64+limits.maxPages*64+limits.maxElements*64+limits.maxTextBytes*2);
  const depthCap=Math.min(64,Math.max(8,Math.ceil(Math.log2(1+limits.maxTextBytes+limits.maxElements+limits.maxPages))));
  let nodes=0,stringBytes=0;const ancestors=new Set<object>();
  const charge=(text:string)=>{if(text.length>outputCap-stringBytes)throw Error('structural string budget exceeded');stringBytes+=bytes(text);if(stringBytes>outputCap)throw Error('structural string budget exceeded');};
  const walk=(value:unknown,depth:number):void=>{
    if(++nodes>nodeCap||depth>depthCap)throw Error('structural node/depth budget exceeded');
    if(value===null||typeof value==='boolean')return;
    if(typeof value==='string'){charge(value);return;}
    if(typeof value==='number'){if(!Number.isFinite(value))throw Error('nonfinite JSON number');return;}
    if(typeof value!=='object')throw Error('unsafe JSON value');
    if(ancestors.has(value))throw Error('cyclic JSON structure');
    ancestors.add(value);
    try{
      if(Array.isArray(value)){
        if(types.isProxy(value)||Object.getPrototypeOf(value)!==Array.prototype||value.length>nodeCap-nodes)throw Error('unsafe array or structural node budget exceeded');
        const own=Reflect.ownKeys(value);if(own.length!==value.length+1)throw Error('sparse/extra/symbol array fields');
        for(let i=0;i<value.length;i++){
          const d=Object.getOwnPropertyDescriptor(value,String(i));if(!d||d.get||d.set||!d.enumerable)throw Error('sparse/accessor array');walk(d.value,depth+1);
        }
      }else{
        const r=validateRecord(value),keys=Object.keys(r);if(keys.length>nodeCap-nodes)throw Error('structural node budget exceeded');
        for(const key of keys){charge(key);walk(Object.getOwnPropertyDescriptor(r,key)!.value,depth+1);}
      }
    }finally{ancestors.delete(value);}
  };
  for(const value of values)walk(value,0);
}

/** Bounded canonical serialization, also used before cloning retained data.
 * Input structures have already passed descriptor/prototype/cycle validation. */
function canonical(value:unknown,cap:number):string{
  let size=0;const chunks:string[]=[];
  const add=(text:string)=>{size+=bytes(text);if(size>cap)throw Error('serialized row/text/output budget exceeded');chunks.push(text);};
  const visit=(item:unknown):void=>{
    if(item===null||typeof item!=='object'){
      if(typeof item==='string'&&item.length>cap-size)throw Error('serialized row/text/output budget exceeded');
      add(JSON.stringify(item));return;
    }
    if(Array.isArray(item)){add('[');item.forEach((v,i)=>{if(i)add(',');visit(v);});add(']');return;}
    add('{');Object.keys(item).sort().forEach((key,i)=>{if(i)add(',');add(JSON.stringify(key));add(':');visit((item as RecordValue)[key]);});add('}');
  };visit(value);return chunks.join('');
}

export function projectDoclingDocument(doc:unknown,context:unknown):ProjectedDocument{
  // Exact shallow context/limits validation is safe before any recursive traversal.
  const ctx=validateRecord(context,['sourceHash','bundleHash','pages','assets','limits']);
  const rawLimits=validateRecord(ctx.limits,['maxPages','maxElements','maxTextBytes','maxImagePixels']);
  if(Object.values(rawLimits).some(value=>!positive(value)))throw Error('limits must be finite positive safe integers');
  const limits=rawLimits as unknown as Limits;
  // Includes fixed schema/hash scaffold and bounded per-page/element metadata.
  // Actual row serialization remains the authority; this is not row estimation.
  const outputCap=finiteBudget(limits.maxTextBytes*4+(limits.maxElements+limits.maxPages)*2048+1024);
  validateJson([context,doc],limits,outputCap);
  if(!hex(ctx.sourceHash)||!hex(ctx.bundleHash))throw Error('source/bundle hashes must be lowercase SHA256');
  if(!Array.isArray(ctx.pages)||!ctx.pages.length||ctx.pages.length>limits.maxPages||
    ctx.pages.some((page,i)=>!positive(page)||i>0&&page<=Number((ctx.pages as unknown[])[i-1])))throw Error('selected physical pages must be sorted unique positive integers within cap');
  const selected=ctx.pages as number[];
  if(!Array.isArray(ctx.assets))throw Error('assets must be an array');
  const assets=new Map<string,Asset>(),paths=new Map<string,string>();
  for(const value of ctx.assets){
    const a=record(value,['uri','path','sha256','bytes','width','height']);
    if(typeof a.uri!=='string'||!a.uri||typeof a.path!=='string'||!a.path.endsWith('.png')||/[\\:\u0000-\u001f\u007f-\u009f]/.test(a.path)||
      a.path.split('/').some(part=>!part||part==='.'||part==='..')||!hex(a.sha256)||!positive(a.bytes)||!positive(a.width)||!positive(a.height)||
      a.width>Math.floor(limits.maxImagePixels/a.height))throw Error('invalid asset path/hash/dimensions or pixel cap');
    const asset={uri:a.uri,path:a.path,sha256:a.sha256,bytes:a.bytes,width:a.width,height:a.height} as Asset;
    const key=canonical(asset,outputCap),old=assets.get(asset.uri);
    if(old&&paths.get(old.path)!==key||paths.has(asset.path)&&paths.get(asset.path)!==key)throw Error('conflicting asset URI/path alias');
    assets.set(asset.uri,asset);paths.set(asset.path,key);
  }
  const image=(value:unknown):Asset|null=>{
    if(value===undefined||value===null)return null;
    const r=record(value),size=record(r.size);
    if(r.mimetype!=='image/png'||typeof r.uri!=='string'||!positive(size.width)||!positive(size.height)||size.width>Math.floor(limits.maxImagePixels/size.height))throw Error('invalid image metadata/pixel cap');
    const asset=assets.get(r.uri);if(!asset||asset.width!==size.width||asset.height!==size.height)throw Error('unknown image URI or host asset dimension mismatch');
    return {...asset};
  };
  const d=record(doc);if(d.schema_name!=='DoclingDocument'||d.version!=='1.10.0')throw Error('unsupported Docling schema/version');
  const pages=record(d.pages),keys=Object.keys(pages);
  if(keys.length!==selected.length||keys.some(key=>!selected.some(page=>String(page)===key)))throw Error('document physical pages differ from selected pages');
  const resultPages:ProjectedPage[]=selected.map(pageNo=>{
    const entry=record(pages[String(pageNo)]),size=record(entry.size);
    if(entry.page_no!==pageNo||typeof size.width!=='number'||!Number.isFinite(size.width)||size.width<=0||typeof size.height!=='number'||!Number.isFinite(size.height)||size.height<=0)throw Error('invalid physical page identity/dimensions');
    return {pageNo,width:size.width,height:size.height,image:image(entry.image),texts:[],pictures:[],tables:[]};
  });
  const pageMap=new Map(resultPages.map(page=>[page.pageNo,page]));
  for(const kind of ['texts','pictures','tables'])if(!Array.isArray(d[kind]))throw Error('substantive element arrays required');
  const texts=d.texts as unknown[],pictures=d.pictures as unknown[],tables=d.tables as unknown[];
  if(texts.length+pictures.length+tables.length>limits.maxElements)throw Error('source element cap exceeded');
  for(const [kind,items] of [['texts',texts],['pictures',pictures],['tables',tables]] as const)
    items.forEach((item,i)=>{if(record(item).self_ref!==`#/${kind}/${i}`)throw Error('invalid element self_ref');});
  const textIds=new Set(texts.map((_v,i)=>`#/texts/${i}`));
  const unmapped:UnmappedElement[]=[],issues:ProjectionIssue[]=[],alternateTexts:AlternateText[]=[];
  const base={schema:'mira-docling-projection-v1' as const,status:'converted_unverified' as const,contentVerified:false as const,
    sourceHash:ctx.sourceHash,bundleHash:ctx.bundleHash,pages:resultPages,unmapped,issues,alternateTexts};
  let outputBytes=bytes(canonical({...base,projectionHash:'0'.repeat(64)},outputCap)),sourceBytes=0;
  const charge=(amount:number)=>{sourceBytes+=amount;if(sourceBytes>limits.maxTextBytes)throw Error('source text/table byte cap exceeded');};
  const append=<T>(target:T[],row:T,tableJson?:string)=>{
    const encoded=canonical(row,outputCap-outputBytes-2);outputBytes+=bytes(encoded)+2;
    target.push(tableJson===undefined?row:{...row,data:JSON.parse(tableJson)});
  };
  const bbox=(value:unknown,page:ProjectedPage):BoundingBox=>{
    const r=record(value),{l,t,r:right,b,coord_origin:origin}=r;
    if([l,t,right,b].some(v=>typeof v!=='number'||!Number.isFinite(v))||(origin!=='TOPLEFT'&&origin!=='BOTTOMLEFT'))throw Error('invalid bbox');
    const box:BoundingBox={l:l as number,t:t as number,r:right as number,b:b as number,coord_origin:origin};
    if(box.r<box.l||box.l<-.01||box.r>page.width+.01||
      (origin==='TOPLEFT'?(box.b<box.t||box.t<-.01||box.b>page.height+.01):(box.t<box.b||box.b<-.01||box.t>page.height+.01)))throw Error('bbox order/page bounds invalid');
    return box;
  };
  const span=(value:unknown,textLength?:number):[number,number]|undefined=>{
    if(value===undefined&&textLength===undefined)return;
    if(!Array.isArray(value)||value.length!==2||!Number.isSafeInteger(value[0])||!Number.isSafeInteger(value[1])||value[0]<0||value[1]<value[0]||textLength!==undefined&&value[1]>textLength)throw Error('invalid provenance charspan');
    return [value[0],value[1]];
  };
  for(const [kind,items] of [['text',texts],['picture',pictures],['table',tables]] as const)for(const raw of items){
    const item=record(raw),elementId=item.self_ref as string;
    if(typeof item.label!=='string'||item.label.length>1024)throw Error('invalid element label');
    let codePoints:string[]|undefined,tableJson:string|undefined,sourceText:string|undefined;
    let differs=false;const captions:string[]=[];
    if(kind==='text'){
      if(typeof item.text!=='string')throw Error('missing/nonstring extracted text');
      if(Object.hasOwn(item,'orig')&&typeof item.orig!=='string')throw Error('malformed original text representation');
      if(item.text.length>limits.maxTextBytes-sourceBytes)throw Error('source text byte cap exceeded');charge(bytes(item.text));
      sourceText=Object.hasOwn(item,'orig')?item.orig as string:item.text;
      differs=sourceText!==item.text;
      if(differs){if(sourceText.length>limits.maxTextBytes-sourceBytes)throw Error('source original text byte cap exceeded');charge(bytes(sourceText));}
      // Docling spans can refer to untreated orig while enrichment changes text.
      // Slice exactly that representation; never invent normalized/LaTeX offsets.
      codePoints=Array.from(sourceText);
    }
    if(kind==='table'&&item.data!==undefined){tableJson=canonical(item.data,limits.maxTextBytes-sourceBytes);charge(bytes(tableJson));}
    if(kind==='picture'&&item.captions!==undefined){
      if(!Array.isArray(item.captions))throw Error('invalid caption references');
      for(const value of item.captions){const ref=typeof value==='string'?value:record(value).$ref;if(typeof ref!=='string'||!textIds.has(ref))throw Error('foreign caption reference');charge(bytes(ref));captions.push(ref);}
    }
    const pictureImage=kind==='picture'?image(item.image):null;
    const prov=item.prov===undefined?[]:item.prov;if(!Array.isArray(prov))throw Error('invalid provenance array');
    const seen=new Set<string>(),pageNos=new Set<number>();
    const representation=differs?'orig-unverified' as const:'text-unverified' as const;
    if(!prov.length)append(unmapped,{elementId,kind,...(kind==='text'?{text:sourceText!,representation}:{})});
    for(const value of prov){
      const p=record(value),page=pageMap.get(p.page_no as number);if(!page)throw Error('provenance references unselected physical page');
      const box=bbox(p.bbox,page),charspan=span(p.charspan,codePoints?.length);
      const key=canonical({pageNo:page.pageNo,bbox:box,charspan:charspan??null},outputCap);if(seen.has(key))throw Error('duplicate exact provenance');seen.add(key);pageNos.add(page.pageNo);
      if(kind==='text')append(page.texts,{elementId,label:item.label,text:codePoints!.slice(charspan![0],charspan![1]).join(''),charspan:charspan!,bbox:box,representation});
      else if(kind==='picture')append(page.pictures,{elementId,label:item.label,image:pictureImage&&{...pictureImage},bbox:box,captions:[...captions]});
      else{
        // Check actual serialized row while data still references validated input;
        // append clones only once that complete row fits the remaining budget.
        append(page.tables,{elementId,label:item.label,bbox:box,data:tableJson===undefined?null:item.data},tableJson);
      }
    }
    if(kind==='text'){
      const physicalPages=[...pageNos].sort((a,b)=>a-b);
      if(item.text==='')append(issues,{elementId,kind:'empty-extracted-text',pageNos:[...physicalPages]});
      if(differs){
        append(issues,{elementId,kind:'text-representation-differs',pageNos:[...physicalPages]});
        append(alternateTexts,{elementId,originalText:sourceText!,sanitizedText:item.text as string,spanBasis:'orig',pageNos:physicalPages});
      }
    }
  }
  // The final property adds exactly 84 bytes for ,"projectionHash":"<64 hex digits>".
  const encoded=canonical(base,outputCap-84),projectionHash=createHash('sha256').update(encoded).digest('hex');
  return {...base,projectionHash};
}


