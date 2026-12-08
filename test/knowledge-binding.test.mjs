import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,readdirSync,rmSync,unlinkSync,existsSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {createModels,fauxProvider,fauxAssistantMessage,fauxToolCall} from '@earendil-works/pi-ai';
import {openMain} from '../src/runtime/main/main.ts';
import {MainService} from '../src/runtime/main/main-service.ts';
import {KnowledgeTools} from '../src/runtime/knowledge/knowledge-tools.ts';
import {WorkspaceFiles} from '../src/runtime/artifacts/workspace-files.ts';
const sha=b=>createHash('sha256').update(b).digest('hex');
const manifest=JSON.parse(readFileSync(new URL('./fixtures/knowledge-base/manifest.json',import.meta.url),'utf8'));
const datasetId=manifest.datasetId,packet=manifest.sources.filter(s=>['memory','phase','cost'].includes(s.id));
assert.equal(packet.length,3);
const paths=packet.map(s=>s.id+'.md');
const call=(name,args)=>fauxAssistantMessage(fauxToolCall(name,args),{stopReason:'toolUse'});
const finish=(message,evidence)=>fauxAssistantMessage(message);
const last=c=>JSON.parse(c.messages.findLast(m=>m.role==='toolResult'&&m.toolName==='knowledge_search').content.find(b=>b.type==='text').text);
const search=query=>call('knowledge_search',{datasetId,query,sourceIds:['memory']});
function tree(root){
  const result={};if(!existsSync(root))return result;
  const walk=(dir,prefix='')=>{for(const e of readdirSync(dir,{withFileTypes:true})){
    const name=prefix+e.name;if(e.isDirectory())walk(join(dir,e.name),name+'/');else result[name]=readFileSync(join(dir,e.name)).toString('hex');
  }};walk(root);return result;
}
function fixture(){
  const root=mkdtempSync(join(tmpdir(),'mira-binding-')),directory=join(root,'state'),workspace=join(root,'workspace');
  mkdirSync(directory);mkdirSync(workspace);
  for(const s of packet){const bytes=readFileSync(resolve(s.path));assert.equal(sha(bytes),s.sha256);writeFileSync(join(workspace,s.id+'.md'),bytes);}
  const faux=fauxProvider({api:'knowledge-binding',tokensPerSecond:Infinity}),models=createModels();models.setProvider(faux.provider);
  const options={directory,workId:'binding-work',models,authorize:async()=>({apiKey:'local'}),sources:[],
    grant:{id:'local-faux',provider:'faux',model:'faux-1',expiresAt:Date.now()+600000,maxCalls:80},
    workspace:{root:workspace,files:paths,writablePaths:paths,execution:'trusted-local',
      checks:[{id:'local',description:'unused',executable:process.execPath,args:['--version'],timeoutMs:1000}]}};
  const knowledgeRoot=join(directory,'.knowledge','binding-work');
  const registry=()=>{const project=readdirSync(knowledgeRoot).find(n=>n.startsWith('p-'));return JSON.parse(readFileSync(join(knowledgeRoot,project,'registry.json'),'utf8'));};
  return {directory,workspace,faux,options,knowledgeRoot,registry,cleanup:()=>rmSync(root,{recursive:true,force:true})};
}
function seedResponses(){return [
  ...packet.map(s=>call('knowledge_register',{datasetId,sourceId:s.id,path:s.id+'.md',expectedHash:s.sha256})),
  search('51'),c=>{const r=last(c);assert.ok(r.hits.length);assert.match(r.hits[0].text,/51/);return finish(r.hits[0].text,[r.receiptId]);}
];}
async function seed(f,main){f.faux.setResponses(seedResponses());const out=await main.run('register-and-answer','登錄三份來源並查記憶原文');assert.equal(out.state,'answered');return out;}
function adapter(f,main,read,scope=f.options.workspace){
  const workspace=new WorkspaceFiles(main.authority,main.journal,main.binding,scope,join(f.directory,'adapter-state'));
  const guard=()=>main.authority.assertCurrent(main.binding);
  return new KnowledgeTools({directory:f.directory,projectId:f.registry().projectId,binding:main.binding,journal:main.journal,
    workspace:{knowledgeSource:path=>read(path,workspace)},guard,bindingGuard:guard});
}

for(const retirement of ['amend','cancel'])test(`${retirement} guard precedes source reads, inheritance and storage mutation`,async()=>{
  const f=fixture();let main;
  try{
    main=await openMain(f.options);await seed(f,main);let reads=0;
    const a=adapter(f,main,(path,w)=>{reads++;return w.knowledgeSource(path);});
    main.authority[retirement](main.binding.workId,main.binding.revision);
    const before=tree(f.knowledgeRoot),deps=main.journal.entries('knowledge-dependency:');
    assert.equal(a.valid(1),false);assert.throws(()=>a.assertCurrent(),/stale-work/);assert.throws(()=>a.inherit([1]),/stale-work/);
    assert.throws(()=>a.evidence('unused'),/stale-work/);assert.equal(reads,0);
    assert.deepEqual(tree(f.knowledgeRoot),before);assert.deepEqual(main.journal.entries('knowledge-dependency:'),deps);
    const unused=join(f.directory,'unused');assert.throws(()=>new KnowledgeTools({directory:unused,projectId:'p-test',binding:main.binding,
      journal:main.journal,workspace:{knowledgeSource:()=>assert.fail('unexpected read')},guard:()=>{},bindingGuard:()=>main.authority.assertCurrent(main.binding)}),/stale-work/);
    assert.equal(existsSync(unused),false);
  }finally{if(main)await main.close();f.cleanup();}
});

for(const fail of [false,true])test(`cancellation during ${fail?'rejected':'successful'} read cannot persist missing or new bytes`,async()=>{
  const f=fixture();let main;
  try{
    main=await openMain(f.options);await seed(f,main);writeFileSync(join(f.workspace,'memory.md'),'改動不能由取消的 adapter 保存');
    const a=adapter(f,main,(path,w)=>{const value=w.knowledgeSource(path);main.authority.cancel(main.binding.workId,main.binding.revision);
      if(fail)throw Error('workspace-read-rejected');return value;});
    const before=tree(f.knowledgeRoot);assert.equal(a.valid(1),false);assert.deepEqual(tree(f.knowledgeRoot),before);
  }finally{if(main)await main.close();f.cleanup();}
});

test('current permission revocation is still a real missing correction',async()=>{
  const f=fixture();let main;
  try{
    main=await openMain(f.options);await seed(f,main);
    const restricted={...f.options.workspace,files:['phase.md','cost.md'],writablePaths:['phase.md','cost.md']};
    const a=adapter(f,main,(path,w)=>w.knowledgeSource(path),restricted);
    assert.equal(a.valid(1),false);assert.equal(f.registry().datasets[datasetId].memory.status,'missing');assert.ok(readFileSync(join(f.workspace,'memory.md')).length);
  }finally{if(main)await main.close();f.cleanup();}
});
