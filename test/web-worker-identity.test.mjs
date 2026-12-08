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
test('authenticated whitelist and no-progress browser identities preserve literal provider text and version labels',async t=>{
 const root=mkdtempSync(join(tmpdir(),'mira-web-identity-')),accessCode=randomBytes(32).toString('base64url');const faux=fauxProvider({api:'web-identity',tokensPerSecond:Infinity}),models=createModels();models.setProvider(faux.provider);
 const service=new MainService({inboxFile:join(root,'service.sqlite'),openWork:()=>openMain({directory:join(root,'main'),workId:'work',models,sources:[],authorize:async()=>({apiKey:'offline'}),grant:{id:'main',provider:'faux',model:'faux-1',expiresAt:Date.now()+60000,maxCalls:5}})});
 const web=await serveMainWeb({service,workId:'work',conversationId:'chat',accessCode,port:0});t.after(async()=>{await web.close();await service.close();rmSync(root,{recursive:true,force:true});});
 assert.equal((await fetch(web.localOrigin+'/api/state')).status,401);
 const login=await fetch(web.localOrigin+'/api/login',{method:'POST',headers:{Origin:web.origin,'Content-Type':'application/json'},body:JSON.stringify({code:accessCode})});assert.equal(login.status,200);const cookie=login.headers.get('set-cookie').split(';')[0];
 const original=service.status.bind(service);service.status=async id=>{const s=await original(id);return {...s,main:{...s.main,workers:[...['pi-agent','pi-review','claude-agent','claude-review'].map(route=>({id:'agy-'+route,state:'completed',route})),{id:'completed',state:'completed',route:'pi',requestedModel:'requested',reportedModel:'<img src=x onerror=alert(1)>',role:'review',thinking:'high',revision:1,prompt:'PRIVATE_PROMPT',stdout:'PRIVATE_OUTPUT',events:'PRIVATE_EVENTS'},{id:'legacy',state:'completed',pool:'local-openai'},{id:'router',state:'unconfirmed',route:'openrouter',requestedModel:' vendor/model ',reportedModel:null,role:' ',thinking:'',revision:0,reason:'timeout'},{id:'old-completed',state:'completed',route:'agy',revision:2,historical:false}]}};};
 const response=await fetch(web.localOrigin+'/api/state',{headers:{Cookie:cookie}});assert.equal(response.status,200);const state=await response.json();assert.doesNotMatch(JSON.stringify(state),/PRIVATE_PROMPT|PRIVATE_OUTPUT|PRIVATE_EVENTS/);
 for(const route of ['pi-agent','pi-review','claude-agent','claude-review'])assert.equal(state.workers.find(w=>w.id==='agy-'+route).route,route);
 const legacy=state.workers.find(w=>w.id==='legacy');assert.equal(legacy.route,'local-openai');for(const key of ['requestedModel','reportedModel','role','thinking','revision','historical'])assert.equal(legacy[key],null);
 const router=state.workers.find(w=>w.id==='router');assert.equal(router.requestedModel,' vendor/model ');for(const key of ['reportedModel','role','thinking','revision','historical'])assert.equal(router[key],null);
 assert.equal(state.workers.find(w=>w.id==='completed').historical,false);const old=state.workers.find(w=>w.id==='old-completed');assert.equal(old.revision,2);assert.equal(old.historical,true);assert.equal(old.state,'completed');

});
