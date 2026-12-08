/** One place that releases what openMain opened, on a failed start and on close() alike.
 * Resources register when they are created. dispose() runs stage by stage (session, then
 * resource, then core) and newest-first inside a stage, so the conversation harness stops
 * before the workers, the workers before the stores they may still write, and the journal
 * and work authority close last. A failing release does not stop the others; the first
 * error is rethrown after every release has run. dispose() is idempotent. */
export type ScopeStage='session'|'resource'|'core';
const ORDER:readonly ScopeStage[]=['session','resource','core'];
type Release=()=>unknown;

export class RuntimeScope{
  private readonly entries:{stage:ScopeStage;label:string;release:Release}[]=[];
  private done:Promise<void>|undefined;
  /** Register a release. Throws after dispose() started, since nothing would run it. */
  onDispose(stage:ScopeStage,label:string,release:Release):void{
    if(this.done)throw Error('runtime-scope-disposed: '+label);
    this.entries.push({stage,label,release});
  }
  dispose():Promise<void>{
    return this.done??=(async()=>{
      const failures:unknown[]=[];
      for(const stage of ORDER)for(const entry of this.entries.filter(e=>e.stage===stage).reverse()){
        try{await entry.release();}catch(error){failures.push(error);}
      }
      this.entries.length=0;
      if(failures.length)throw failures[0];
    })();
  }
}
