/** Privacy mode (owner 2026-11-26: 「隱私模式就是過濾隱私」; design: docs/history/pre-20261130/plans/routing-and-cost.md#privacy-and-discussion-modes).
 * A lexical filter, not semantic anonymization: the owner's own term list plus structured personal data (email, phone,
 * Taiwan ID, payment card, public IPv4, credentials). Matching runs on NFKC-folded, lower-cased text, so full-width and
 * half-width forms and letter case match alike; terms also match their decomposed accent forms. Traditional/Simplified
 * variants are NOT folded (that needs a conversion dictionary this runtime does not ship): list both forms in the terms.
 * Terms written only in ASCII letters and digits match whole words ('kris' does not match inside 'Krishna'); other
 * terms (Chinese names) match anywhere.
 * Matches become stable placeholders `[PRIVATE_n]`; the same value keeps the same number for the whole conversation, and
 * results are restored locally. Text that already looks like a placeholder is itself replaced, so it cannot collide.
 * It cannot stop a model from inferring identity from the task content itself. */

export type PrivacyFinding={kind:string;start:number;end:number};
export type PrivacyRules={terms:readonly string[]};
export type VaultStore={load():VaultEntry[]|undefined;save(entries:VaultEntry[]):void};
export type VaultEntry={n:number;key:string;value:string};

const fold=(s:string)=>s.normalize('NFKC').toLowerCase();

/** Folded text with, for every folded UTF-16 unit, the original [start,end) it came from. */
function folded(text:string){
  let out='';const from:number[]=[],to:number[]=[];
  for(let i=0;i<text.length;){
    const cp=text.codePointAt(i)!,ch=String.fromCodePoint(cp),f=fold(ch);
    for(let k=0;k<f.length;k++){from.push(i);to.push(i+ch.length);}
    out+=f;i+=ch.length;
  }
  return {out,from,to};
}

/** Taiwan national ID and resident certificate checksum (letter code, then weights 1,9,8,...,1). The old resident
 * certificate form has a second letter (A-D) whose code's last digit takes the place of the first digit. */
const TW_LETTERS='abcdefghjklmnpqrstuvxywzio';
function twIdValid(id:string):boolean{
  const code=TW_LETTERS.indexOf(id[0]!)+10;if(code<10)return false;
  const second=/[a-d]/.test(id[1]!)?String((TW_LETTERS.indexOf(id[1]!)+10)%10):id[1]!;
  const digits=[Math.floor(code/10),code%10,...(second+id.slice(2)).split('').map(Number)];
  const weights=[1,9,8,7,6,5,4,3,2,1,1];
  return digits.reduce((sum,d,i)=>sum+d*weights[i]!,0)%10===0;
}
function luhn(digits:string):boolean{
  let sum=0;for(let i=0;i<digits.length;i++){let d=Number(digits[digits.length-1-i]);if(i%2){d*=2;if(d>9)d-=9;}sum+=d;}
  return sum%10===0;
}
/** Private, link-local and documentation ranges say nothing about the owner; public and CGNAT (tailnet) addresses do. */
function publicIp(ip:string):boolean{
  const [a,b]=ip.split('.').map(Number) as [number,number];
  return !(a===0||a===10||a===127||a===255||(a===172&&b>=16&&b<=31)||(a===192&&b===168)||(a===169&&b===254));
}
/** A credential value, not a type name or placeholder word: long, or mixing in a digit or symbol. */
const secretValue=(v:string)=>v.length>=16||v.length>=6&&/[\d\W_]/.test(v);

type Pattern={kind:string;re:RegExp;accept?:(match:string,before:string,groups?:Record<string,string|undefined>)=>boolean};
/** Applied to folded text. Boundaries keep them off hashes, receipt ids and timestamps (see the tests). */
const PATTERNS:Pattern[]=[
  {kind:'secret',re:/-----begin (?:rsa |ec |openssh |dsa )?private key-----[\s\S]*?-----end (?:rsa |ec |openssh |dsa )?private key-----/g},
  {kind:'secret',re:/(?<![a-z0-9])(?:sk-[a-z0-9_-]{20,}|sk-(?:or-v1|ant|proj)-[a-z0-9_-]{8,}|gh[pousr]_[a-z0-9]{20,}|github_pat_[a-z0-9_]{20,}|akia[0-9a-z]{16}|aiza[0-9a-z_-]{30,}|xox[abpr]-[a-z0-9-]{10,})(?![a-z0-9])/g},
  {kind:'secret',re:/\bbearer\s+[a-z0-9._~+\/-]{16,}=*/g},
  {kind:'secret',re:/(?<![a-z0-9])[a-z0-9_]*(?:api[_ -]?key|secret|password|passwd|pwd|access[_ -]?token|refresh[_ -]?token|auth[_ -]?token)["']?\s*[:=]\s*(?:["'](?<quoted>[^"'\n]{6,200})["']|(?<value>[^\s"',;]{4,}))/g,
    // A quoted passphrase may hold spaces; an unquoted value must look like a credential, not a type name.
    accept:(_m,_b,g)=>g?.quoted!==undefined||secretValue(g?.value??'')},
  {kind:'email',re:/(?<![\w.%+-])(?<local>[a-z0-9._%+-]+)@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}(?![\w-])/g,
    // git@host is an SSH remote, not a mailbox.
    accept:(_m,_b,g)=>g?.local!=='git'},
  {kind:'phone',re:/(?<![\w+])\+\d{1,3}[- ]?\(?\d{1,4}\)?(?:[- ]?\d{2,4}){2,4}(?![\w])/g},
  {kind:'phone',re:/(?<![\w-])09\d{2}[- ]?\d{3}[- ]?\d{3}(?![\w-])/g},
  {kind:'phone',re:/(?<![\w-])\(?0[2-8]\d?\)?[- ]?\d{3,4}[- ]?\d{4}(?![\w-])/g},
  {kind:'tw-id',re:/(?<![a-z0-9])[a-z][1289a-d]\d{8}(?![a-z0-9])/g,accept:m=>twIdValid(m)},
  // 16-digit cards (Visa, Mastercard, JCB, Discover, UnionPay) and 15-digit American Express, grouped or not.
  {kind:'card',re:/(?<![\w-])(?:[2-6]\d{3}(?:[ -]?\d{4}){3}|3[47]\d{2}[ -]?\d{6}[ -]?\d{5})(?![\w-])/g,accept:m=>luhn(m.replace(/[ -]/g,''))},
  {kind:'ipv4',re:/(?<![\w.])(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?![\w.])/g,
    // "Python 3.12.1.0", "v1.2.3.4": a version, not an address.
    accept:(m,before)=>publicIp(m)&&!/(?:\bv|version|python|node|ver\.?|release)\s*$/.test(before)},
];
/** Anything a restore would read as a placeholder. */
const PLACEHOLDER_LIKE=/[[［]\s*private[\s_\-＿－]*\d{1,6}\s*[\]］]|(?<![\w[［])private[_\-＿－]\d{1,6}(?!\w)/g;

export function validatePrivacyRules(value:unknown):PrivacyRules{
  if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).some(k=>k!=='terms'))throw Error('invalid-privacy-rules');
  const terms=(value as {terms?:unknown}).terms;
  if(!Array.isArray(terms)||terms.length>500||terms.some(t=>typeof t!=='string'||fold(t).trim().length<2||t.length>200))
    throw Error('invalid-privacy-terms');
  return {terms:[...new Set(terms.map(t=>t.trim()))]};
}

const wordChar=(c:string|undefined)=>!!c&&/[a-z0-9]/.test(c);
/** Every finding in original-text offsets, overlapping ones merged to the earliest/longest. */
export function findPrivate(text:string,rules:PrivacyRules):PrivacyFinding[]{
  // Packets embed file text as JSON strings: \" and \n would otherwise hide 'password = "…"' or a phone number after a
  // line break. Same-length view: an escaped quote keeps its quote, other escapes become spaces.
  const scan=text.replace(/\\[ntr"'\\/]/g,m=>m[1]==='"'||m[1]==="'"?' '+m[1]:'  ');
  const {out,from,to}=folded(scan);
  const raw:PrivacyFinding[]=[];
  const span=(kind:string,s:number,e:number)=>{if(e>s)raw.push({kind,start:from[s]!,end:to[e-1]!});};
  for(const term of rules.terms){
    const forms=new Set([fold(term).trim(),folded(term.normalize('NFD')).out.trim()].filter(Boolean));
    for(const t of forms){
      const whole=/^[a-z0-9]+(?:[ ._-][a-z0-9]+)*$/.test(t);
      for(let i=out.indexOf(t);i>=0;i=out.indexOf(t,i+1))
        if(!whole||!wordChar(out[i-1])&&!wordChar(out[i+t.length]))span('term',i,i+t.length);
    }
  }
  for(const p of PATTERNS){p.re.lastIndex=0;
    for(const m of out.matchAll(p.re))
      if(!p.accept||p.accept(m[0],out.slice(Math.max(0,m.index!-12),m.index!),m.groups))span(p.kind,m.index!,m.index!+m[0].length);}
  PLACEHOLDER_LIKE.lastIndex=0;
  for(const m of out.matchAll(PLACEHOLDER_LIKE))span('placeholder-literal',m.index!,m.index!+m[0].length);
  raw.sort((a,b)=>a.start-b.start||b.end-a.end);
  const merged:PrivacyFinding[]=[];
  for(const f of raw){const last=merged.at(-1);if(last&&f.start<last.end){if(f.end>last.end)last.end=f.end;continue;}merged.push({...f});}
  return merged;
}

/** What a model sends back: the exact form in any case, full-width brackets or separators, spaces; or the bare
 * upper-case form (a lower-case `private_1` is too likely to be a code identifier). */
const TOKEN=/[[［]\s*private[\s_\-＿－]*(\d{1,6})\s*[\]］]|(?<![\w[［])PRIVATE[_\-＿－](\d{1,6})(?!\w)/gi;

/** Conversation-wide placeholder table. Values never leave the machine; the store is the host's local journal. */
export class PrivacyVault{
  private entries:VaultEntry[];private readonly store:VaultStore;
  private readonly byKey=new Map<string,VaultEntry>();private readonly byNum=new Map<number,VaultEntry>();
  constructor(store:VaultStore){
    this.store=store;this.entries=store.load()??[];
    for(const e of this.entries){this.byKey.set(e.key,e);this.byNum.set(e.n,e);}
  }
  get size(){return this.entries.length;}
  private token(value:string,deferSave=false):{placeholder:string;added:boolean}{
    // Exact value: 'KRIS' and 'kris' get their own numbers, so each restores to its own spelling.
    const key=value;
    let entry=this.byKey.get(key),added=false;
    if(!entry){
      entry={n:this.entries.length+1,key,value};
      this.entries=[...this.entries,entry];this.byKey.set(key,entry);this.byNum.set(entry.n,entry);
      added=true;if(!deferSave)this.store.save(this.entries);
    }
    return {placeholder:`[PRIVATE_${entry.n}]`,added};
  }
  /** Replace every finding with its placeholder. `masked` counts replaced spans. */
  mask(text:string,rules:PrivacyRules):{text:string;masked:number}{
    const findings=findPrivate(text,rules);if(!findings.length)return {text,masked:0};
    let out='',at=0,dirty=false;
    for(const f of findings){const value=text.slice(f.start,f.end);
      // Idempotent: a placeholder this vault issued stays itself (repair prompts quote masked text back).
      const own=f.kind==='placeholder-literal'&&/^\[PRIVATE_(\d{1,6})\]$/.exec(value);
      let replacement:string;
      if(own&&this.byNum.has(Number(own[1])))replacement=value;
      else{const t=this.token(value,true);replacement=t.placeholder;if(t.added)dirty=true;}
      out+=text.slice(at,f.start)+replacement;at=f.end;}
    if(dirty)this.store.save(this.entries);
    return {text:out+text.slice(at),masked:findings.length};
  }
  /** Put the original values back. `unknown` lists placeholder-like text left as it was: numbers this conversation
   * never issued (a model invented or garbled one) and forms too ambiguous to restore. */
  restore(text:string):{text:string;unknown:string[]}{
    const unknown:string[]=[];
    const out=text.replace(TOKEN,(match:string,a:string|undefined,b:string|undefined)=>{
      // A bare lower-case `private_1` is left alone: more likely a code identifier than a mangled placeholder.
      if(b!==undefined&&!/^PRIVATE/.test(match))return match;
      const n=Number(a??b),entry=this.byNum.get(n);
      if(!entry){unknown.push(match);return match;}
      return entry.value;
    });
    return {text:out,unknown};
  }
}
