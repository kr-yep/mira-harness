import {readLocalApiKey} from '../providers/local-main-connection.ts';

/** One short label per conversation (owner 2026-12-02: 「用模型生成的一句話來幫我精準定位每個對話框的意義」).
 * A side call to the local model, outside Main's journal: it reads no tools, sends nothing to the cloud,
 * and a failure only leaves the first-sentence title in place. One try, no retry.
 * Throws when the model cannot be reached (try again later); returns null when it answered without a usable label. */
export type ConversationLabel={title:string;topic:string};
export type ConversationNamer=(input:{first:string;reply:string})=>Promise<ConversationLabel|null>;

const PROMPT=`你幫一段對話取名字，讓人在對話清單裡一眼知道這段在做什麼。
只回 JSON：{"title":"…","topic":"…"}
- title：一句話，最多 20 個字，說出這段對話要做的事或結論，不要「關於」「討論」這類空話。
- topic：最多 6 個字的分類，例如「畢業專題」「論文」「Mira 開發」「生活」，同類對話要用同一個詞。
用繁體中文。`;

export function parseLabel(text:string):ConversationLabel|null{
  const match=/\{[\s\S]*\}/.exec(text.replace(/<think>[\s\S]*?<\/think>/g,''));
  if(!match)return null;
  let value:unknown;try{value=JSON.parse(match[0]);}catch{return null;}
  if(!value||typeof value!=='object')return null;
  const clean=(raw:unknown,max:number)=>{
    if(typeof raw!=='string')return '';
    const flat=raw.replace(/[\x00-\x1f\x7f]/g,' ').trim().replace(/\s+/g,' ').replace(/^[「『"]+|[」』"。．.]+$/gu,'');
    return [...flat].length<=max?flat:'';
  };
  const title=clean((value as Record<string,unknown>).title,24),topic=clean((value as Record<string,unknown>).topic,8);
  return title&&topic?{title,topic}:null;
}

const excerpt=(text:string,max:number)=>{const chars=[...text.trim()];return chars.length>max?chars.slice(0,max).join('')+'…':chars.join('');};

export function localConversationNamer({baseUrl,model,apiKeyFile,openaiCompatible=false,timeoutMs=60_000,fetch=globalThis.fetch}:
  {baseUrl:string;model:string;apiKeyFile?:string;openaiCompatible?:boolean;timeoutMs?:number;fetch?:typeof globalThis.fetch}):ConversationNamer{
  if(!/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+\/v1$/.test(baseUrl))throw Error('conversation-namer-must-be-local');
  return async ({first,reply})=>{
    const key=apiKeyFile?readLocalApiKey(apiKeyFile):undefined;
    if(apiKeyFile&&!key)throw Error('conversation-namer-key-missing');
    const response=await fetch(baseUrl+'/chat/completions',{method:'POST',signal:AbortSignal.timeout(timeoutMs),
      headers:{'content-type':'application/json',...(key?{authorization:'Bearer '+key}:{})},
      body:JSON.stringify({model,max_tokens:200,temperature:0.3,stream:false,
        ...(openaiCompatible?{}:{chat_template_kwargs:{enable_thinking:false}}),
        messages:[{role:'system',content:PROMPT},
          {role:'user',content:'使用者第一句：\n'+excerpt(first,800)+'\n\nMira 的回覆開頭：\n'+excerpt(reply,600)}]})});
    if(!response.ok)throw Error('conversation-namer-unavailable:'+response.status);
    let body:any;try{body=await response.json();}catch{return null;}
    const text=body?.choices?.[0]?.message?.content;
    return typeof text==='string'?parseLabel(text):null;
  };
}
