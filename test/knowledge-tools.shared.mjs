import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,rmSync,linkSync,symlinkSync} from 'node:fs';
import {join,dirname} from 'node:path';
import {tmpdir} from 'node:os';
import {createModels,fauxProvider,fauxAssistantMessage,fauxToolCall} from '@earendil-works/pi-ai';
import {openMain} from '../src/runtime/main/main.ts';
import {MainService} from '../src/runtime/main/main-service.ts';
import {WorkspaceFiles} from '../src/runtime/artifacts/workspace-files.ts';
import {WorkAuthority} from '../src/runtime/main/work-authority.ts';
import {MainJournal,digest} from '../src/runtime/main/main-journal.ts';
export const manifest=JSON.parse(readFileSync(new URL('./fixtures/knowledge-base/manifest.json',import.meta.url),'utf8'));
export const call=(name,args)=>fauxAssistantMessage(fauxToolCall(name,args),{stopReason:'toolUse'});
export const finish=(evidence=[],state='answered')=>fauxAssistantMessage(state==='answered'?'verified-current':'refused');
export const raw=c=>c.messages.findLast(m=>m.role==='toolResult').content.find(b=>b.type==='text').text;
export const result=c=>JSON.parse(raw(c));
export const registrations=(datasetId=manifest.datasetId)=>manifest.sources.map(source=>call('knowledge_register',{
  datasetId,sourceId:source.id,path:source.path,expectedHash:source.sha256,documentDate:source.documentDate,
  topics:source.topics,originPath:source.originPath,status:source.status}));
export async function setup(t,responses=[],project='one'){
  const root=mkdtempSync(join(tmpdir(),'mira-knowledge-main-')),workspace=join(root,'workspace');mkdirSync(workspace);
  for(const source of manifest.sources){
    assert.ok(source.path.startsWith('test/fixtures/knowledge-base/materials/'));
    const target=join(workspace,source.path);mkdirSync(dirname(target),{recursive:true});
    // Original packet only; originPath is never opened.
    writeFileSync(target,readFileSync(new URL('../'+source.path,import.meta.url)));
  }
  const faux=fauxProvider({api:'knowledge-main',tokensPerSecond:Infinity});faux.setResponses(responses);
  const models=createModels();models.setProvider(faux.provider);
  const options={directory:join(root,'state'),workId:'work',models,authorize:async()=>({apiKey:'test'}),sources:[],
    project:{id:project,profileHash:digest(project)},
    grant:{id:'test',provider:'faux',model:'faux-1',maxCalls:100,expiresAt:Date.now()+3600000},
    workspace:{root:workspace,files:[...manifest.sources.map(s=>s.path),'output.md','link.md'],writablePaths:['output.md'],execution:'trusted-local',
      checks:[{id:'local',description:'local deterministic temp artifact check',executable:process.execPath,args:['-e','process.exit(0)'],timeoutMs:2000}]}};
  let main=await openMain(options);
  const f={root,workspace,options,faux,get main(){return main;},async reopen(){await main.close();main=await openMain(options);}};
  t.after(async()=>{await main.close();rmSync(root,{recursive:true,force:true});});return f;
}
