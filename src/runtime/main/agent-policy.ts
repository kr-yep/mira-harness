import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

export type AgentRole = 'main' | 'sub';
type Rule = { id:string; text:string; sourceRefs:string[] };
export type AgentPolicy = { schemaVersion:1; revision:number; shared:Rule[]; main:Rule[]; sub:Rule[] };
const object=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
const fields=(v:Record<string,unknown>,keys:string[])=>Object.keys(v).length===keys.length&&Object.keys(v).every(k=>keys.includes(k));

/** Host-maintained role policies. This validates structure, not the truth or authority of their prose. */
export function parseAgentPolicy(input:unknown):AgentPolicy {
  if(!object(input)||!fields(input,['schemaVersion','revision','shared','main','sub'])||input.schemaVersion!==1||
    !Number.isSafeInteger(input.revision)||(input.revision as number)<1)throw Error('invalid-agent-policy');
  const ids=new Set<string>();
  for(const role of ['shared','main','sub']){
    const rules=input[role];
    if(!Array.isArray(rules)||!rules.length||rules.length>16)throw Error('invalid-agent-policy');
    for(const r of rules){
      if(!object(r)||!fields(r,['id','text','sourceRefs'])||typeof r.id!=='string'||!/^[a-z][a-z0-9-]{0,79}$/.test(r.id)||ids.has(r.id)||
        typeof r.text!=='string'||!r.text.trim()||r.text.includes('\0')||Buffer.byteLength(r.text)>2048||
        !Array.isArray(r.sourceRefs)||!r.sourceRefs.length||r.sourceRefs.some(s=>typeof s!=='string'||!s.trim()))throw Error('invalid-agent-policy');
      ids.add(r.id);
    }
  }
  if(Buffer.byteLength(JSON.stringify(input))>24576)throw Error('agent-policy-too-large');
  return structuredClone(input) as AgentPolicy;
}
export function renderAgentPolicy(policy:AgentPolicy,role:AgentRole):string {
  if(role!=='main'&&role!=='sub')throw Error('invalid-agent-role');
  return `Mira ${role} policy:\n`+
    [...policy.shared,...policy[role]].map(r=>`[${r.id}] ${r.text}`).join('\n');
}
export function loadAgentPolicy(path:URL=new URL('../../../config/agent-policy.json',import.meta.url)) {
  const raw=readFileSync(path,'utf8'),policy=parseAgentPolicy(JSON.parse(raw));
  const hash=createHash('sha256').update(raw).digest('hex');
  return {policy,hash,main:renderAgentPolicy(policy,'main'),sub:renderAgentPolicy(policy,'sub')};
}
