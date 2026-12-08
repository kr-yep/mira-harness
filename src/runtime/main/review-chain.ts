// Cross-vendor review chain (owner 2026-11-20: 「一家掛了還有一家 都沒了就自家」).
// Every written-back result is reviewed by another vendor first; when every other vendor is unavailable,
// a same-vendor reviewer may review it and the receipt says so. A changes-requested verdict is final for
// this review: the chain never shops for a more lenient reviewer.
import type {ReviewVerdict} from './checked-session.ts';

/** 'other': a cloud vendor none of the reviewer routes belongs to (DeepSeek, Qwen, Moonshot… reached through OpenRouter).
 * Such vendors are lumped together, so one of them reviewing another counts as same-vendor: the cautious side. */
export type Family='anthropic'|'openai'|'google'|'local'|'other';
export const FAMILIES:readonly Family[]=['anthropic','openai','google','local','other'];
/** Cross-vendor order. Families left out (by default the local model) review only their own family's output, as the last resort. */
export const DEFAULT_REVIEW_ORDER:readonly Family[]=['anthropic','openai','google'];

export const isFamily=(value:unknown):value is Family=>typeof value==='string'&&(FAMILIES as readonly string[]).includes(value);

/** Other families: the policy order first, then cloud vendors the order leaves out; then the drafters' own families
 * (same-vendor review); then the local model as the final fallback unless the order lists it. Every configured
 * reviewer stays reachable, and a same-vendor review never runs while another cloud vendor could. */
export function reviewOrder(drafters:ReadonlySet<Family>,order:readonly Family[]=DEFAULT_REVIEW_ORDER):Family[]{
  if(!drafters.size)throw Error('review-drafter-family-unknown');
  const listed=(f:Family)=>order.includes(f);
  return [...order.filter(f=>!drafters.has(f)),...FAMILIES.filter(f=>f!=='local'&&f!=='other'&&!listed(f)&&!drafters.has(f)),
    ...[...new Set([...order,...FAMILIES])].filter(f=>drafters.has(f)),...FAMILIES.filter(f=>f==='local'&&!listed(f)&&!drafters.has(f))];
}

/** Vendor family of a model by its provider route and model id; undefined when it cannot be told. */
export function modelFamily(provider:string,model:string):Family|undefined{
  if(provider==='local-openai'||provider==='local')return 'local';
  if(provider==='claude-cli'||provider==='anthropic'||provider==='claude')return 'anthropic';
  if(provider==='openai-codex'||provider==='openai'||provider==='pi-openai')return 'openai';
  if(provider==='openrouter'){
    // OpenRouter ids are vendor/model (a leading ~ marks a moving alias); the three reviewer vendors keep their own family.
    const vendor=model.replace(/^~/,'').split('/')[0];
    if(!vendor||!model.includes('/'))return undefined;
    return vendor==='anthropic'?'anthropic':vendor==='openai'?'openai':vendor==='google'?'google':'other';
  }
  if(provider==='google'||provider==='agy'||provider==='agy-cli'){
    if(model.startsWith('gemini-'))return 'google';
    if(model.startsWith('claude-'))return 'anthropic';
    return undefined;
  }
  return undefined;
}

export type ChainReviewer={family:Family;route:string;model:string;run:(signal?:AbortSignal)=>Promise<ReviewVerdict>};
export type ChainSkip={family:Family;route?:string;model?:string;reason:string};
export type ChainVerdict=ReviewVerdict&{reviewerFamily?:Family;sameFamily?:boolean;drafterFamilies:Family[];skipped:ChainSkip[]};

/** Try reviewers in family order. Unavailable (quota at reserve, logged out, call failure, unparsable verdict)
 * moves to the next one; approved or changes-requested stops the chain. */
export async function runReviewChain(args:{drafters:ReadonlySet<Family>;order?:readonly Family[];reviewers:readonly ChainReviewer[];signal?:AbortSignal}):Promise<ChainVerdict>{
  const drafterFamilies=FAMILIES.filter(f=>args.drafters.has(f)),skipped:ChainSkip[]=[];
  for(const family of reviewOrder(args.drafters,args.order)){
    const candidates=args.reviewers.filter(r=>r.family===family);
    if(!candidates.length){skipped.push({family,reason:'not-configured'});continue;}
    for(const reviewer of candidates){
      if(args.signal?.aborted)return {state:'unavailable',reason:'review-aborted',drafterFamilies,skipped};
      let verdict:ReviewVerdict;
      try{verdict=await reviewer.run(args.signal);}
      catch(error){verdict={state:'unavailable',route:reviewer.route,model:reviewer.model,reason:String((error as Error)?.message??error).slice(0,300)};}
      if(args.signal?.aborted)return {state:'unavailable',reason:'review-aborted',drafterFamilies,skipped};
      if(verdict.state==='unavailable'){
        skipped.push({family,route:reviewer.route,model:reviewer.model,reason:verdict.reason??'unavailable'});
        if(!verdict.stopChain)continue;
      }
      return {...verdict,reviewerFamily:family,sameFamily:args.drafters.has(family),drafterFamilies,skipped};
    }
  }
  return {state:'unavailable',reason:('no-reviewer-available: '+skipped.map(s=>s.family+(s.route?'/'+s.route:'')+' '+s.reason).join('; ')).slice(0,600),
    drafterFamilies,skipped};
}
