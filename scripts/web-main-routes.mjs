import {readFileSync,existsSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn} from 'node:child_process';
import {readProfile} from './manual-host.mjs';
import {mainRouteStatus,readMainRoutes,mainModelChoices,currentMainModel} from './main-route.mjs';
import {manageLocalModelService,localModelProfile} from './local-model-service.mjs';
import {launchWindowsIndependent} from '../src/runtime/host/windows-background-host.mjs';

const RECENT_MS=15*60*1000;
/** The page's Main selector (owner 2026-12-02: 「沒在正常的頁面看到可以切main agent的地方」).
 * Lists the routes the launcher profile allows; a switch runs scripts/main-switch.mjs as its own process, because it stops this host. */
export function webMainRoutes(profilePath,{mode,directory,busy,launch=launchSwitch,observe=mainRouteStatus,now=Date.now,choicesOf=mainModelChoices}){
  const log=join(directory,'main-switch.log');
  const configOf=path=>{try{return JSON.parse(readFileSync(path,'utf8'));}catch{return null;}};
  /** Each route row carries the model it runs now and, for Gemini and OpenAI, the models and efforts the owner may pick
   * (owner 2026-12-07: 「讓人家自己選…做在可選擇的視窗」). */
  async function status(){
    const p=readProfile(profilePath),routes=readMainRoutes(p);
    const rows=await observe(p,{modelService:localModelProfile(p)?()=>manageLocalModelService('status',p):undefined});
    return Promise.all(rows.filter(row=>row.state!=='unconfigured').map(async row=>{
      const config=configOf(row.state==='current'?p.config:routes[row.id]?.config);
      const now=config?currentMainModel(row.id,config):{model:null,effort:null};
      let choices=[];try{if(config)choices=await choicesOf(row.id,config);}catch{/* no list: the route keeps its own model */}
      return {id:row.id,label:row.label,state:row.state,reason:row.reason,model:now.model,effort:now.effort??null,...(choices.length?{choices}:{})};
    }));
  }
  async function change(route,choice){
    if(busy())return {ok:false,reason:'Mira 正在做事，這輪做完才能切換。'};
    const row=(await status()).find(item=>item.id===route);
    if(!row)return {ok:false,reason:'沒有這個主模型可以選。'};
    if(choice){
      const offered=row.choices?.find(c=>c.model===choice.model);
      if(!offered)return {ok:false,reason:'這個型號不在目前的清單裡。'};
      if(!offered.efforts.includes(choice.effort))return {ok:false,reason:offered.label+' 沒有這個思考強度。'};
      if(row.state==='current'&&row.model===choice.model&&row.effort===choice.effort)return {ok:false,reason:'目前已經是這個型號和思考強度。'};
    }else if(row.state==='current')return {ok:false,reason:'目前已經是 '+row.label+'。'};
    if(row.state!=='available'&&row.state!=='current')return {ok:false,reason:row.reason};
    await launch([fileURLToPath(new URL('./main-switch.mjs',import.meta.url)),resolve(profilePath),route,mode,log,...(choice?[choice.model,choice.effort]:[])],
      fileURLToPath(new URL('..',import.meta.url)),join(directory,'main-switch.out.log'));
    const label=row.label+(choice?' · '+(row.choices.find(c=>c.model===choice.model).label)+' · '+choice.effort:'');
    return {ok:true,switching:route,label};
  }
  /** The last switch's final line, if recent: the restarted page says whether it worked. */
  function last(){
    if(!existsSync(log))return null;
    let line;try{line=readFileSync(log,'utf8').trim().split('\n').at(-1);}catch{return null;}
    try{const entry=JSON.parse(line);return now()-Date.parse(entry.at)<RECENT_MS?entry:null;}catch{return null;}
  }
  return {status,change,last};
}
async function launchSwitch(args,cwd,out){
  if(process.platform==='win32'){
    const result=await launchWindowsIndependent({args,cwd,log:out});
    if(result.state!=='started')throw Error('main-switch-start-unconfirmed');
    return;
  }
  const child=spawn(process.execPath,args,{cwd,detached:true,stdio:'ignore',windowsHide:true});child.unref();
}
