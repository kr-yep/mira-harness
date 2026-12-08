import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes} from 'node:crypto';
import {createModels,fauxProvider} from '@earendil-works/pi-ai';
import {openMain} from '../src/runtime/main/main.ts';
import {MainService} from '../src/runtime/main/main-service.ts';
import {serveMainWeb} from '../src/runtime/host/web-service.ts';
import {runBrowserApp} from './browser-app-loader.mjs';
class Element{
 children=[];dataset={};listeners={};value='';hidden=false;text='';scrollHeight=0;scrollTop=0;clientHeight=0;classList={add(){},remove(){}};
 set textContent(v){this.text=String(v);this.children=[];}get textContent(){return this.text+this.children.map(c=>c.textContent).join('');}set innerHTML(_){throw Error('unsafe HTML');}
 append(...v){this.children.push(...v);}replaceChildren(...v){this.text='';this.children=v;}setAttribute(){}addEventListener(k,v){this.listeners[k]=v;}focus(){}
}
test('review records are whitelisted in /api/state and rendered with a visible same-vendor label',async t=>{
 const root=mkdtempSync(join(tmpdir(),'mira-web-reviews-')),accessCode=randomBytes(32).toString('base64url');const faux=fauxProvider({api:'web-reviews',tokensPerSecond:Infinity}),models=createModels();models.setProvider(faux.provider);
 const service=new MainService({inboxFile:join(root,'service.sqlite'),openWork:()=>openMain({directory:join(root,'main'),workId:'work',models,sources:[],authorize:async()=>({apiKey:'offline'}),grant:{id:'main',provider:'faux',model:'faux-1',expiresAt:Date.now()+60000,maxCalls:5}})});
 const web=await serveMainWeb({service,workId:'work',conversationId:'chat',accessCode,port:0});t.after(async()=>{await web.close();await service.close();rmSync(root,{recursive:true,force:true});});
 const login=await fetch(web.localOrigin+'/api/login',{method:'POST',headers:{Origin:web.origin,'Content-Type':'application/json'},body:JSON.stringify({code:accessCode})});assert.equal(login.status,200);const cookie=login.headers.get('set-cookie').split(';')[0];
 const reviews=[
  {state:'approved',at:1000,drafter:'main',drafterFamilies:['local'],route:'claude-review',model:'claude-x',reviewerFamily:'anthropic',sameFamily:false,skipped:[],reason:null,
   files:{'a.ts':'PRIVATE_HASH'},feedback:'PRIVATE_FEEDBACK'},
  {state:'approved',at:2000,drafter:'pi-agent',drafterFamilies:['openai'],route:'pi-review',model:'gpt-x',reviewerFamily:'openai',sameFamily:true,
   skipped:[{family:'anthropic',route:'claude-review',reason:'額度用盡',secret:'PRIVATE_SKIP'},{family:'google',route:'agy-review',reason:'未登入'}],reason:null},
  {state:'unavailable',at:3000,drafter:'claude-agent',drafterFamilies:['anthropic'],route:null,model:null,reviewerFamily:null,sameFamily:null,skipped:[],reason:'no-reviewer'}];
 const original=service.status.bind(service);service.status=async id=>{const s=await original(id);return {...s,main:{...s.main,reviews}};};
 const response=await fetch(web.localOrigin+'/api/state',{headers:{Cookie:cookie}});assert.equal(response.status,200);const state=await response.json();
 assert.doesNotMatch(JSON.stringify(state),/PRIVATE_HASH|PRIVATE_FEEDBACK|PRIVATE_SKIP/);
 assert.equal(state.reviews.length,3);
 const fields=['state','at','drafter','drafterFamilies','route','model','reviewerFamily','sameFamily','skipped','reason'].sort();
 for(const r of state.reviews)assert.deepEqual(Object.keys(r).sort(),fields);
 assert.deepEqual(state.reviews[1].skipped,[{family:'anthropic',route:'claude-review',reason:'額度用盡'},{family:'google',route:'agy-review',reason:'未登入'}]);
 assert.equal(state.reviews[0].sameFamily,false);assert.equal(state.reviews[2].reviewerFamily,null);
 assert.equal(faux.state.callCount,0);
});
