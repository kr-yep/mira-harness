import {setTimeout as delay} from 'node:timers/promises';
import {runEdge} from './edge-bridge.mjs';

export type GpuTimings={gpuAdmission?:number;gpuLoad?:number;gpuQueue?:number};
type Gpu = {
  snapshot():{ready:boolean;freeVramMiB:number;freeRamMiB:number;gpuBusyPercent:number};
  acquire(signal?:AbortSignal,timings?:GpuTimings):Promise<()=>void>;
  releaseIdle():Promise<boolean>;
  pause(value:boolean):Promise<boolean>;
};
export const edgeGpu=()=>(globalThis as typeof globalThis & {__miraEdgeGpu?:Gpu}).__miraEdgeGpu;

// Only an explicit local request may wait out a transient graphics load.
export async function warmSnapshot(manager:Gpu,signal?:AbortSignal,waitMs=1100){
  const end=performance.now()+waitMs;
  let gpu=manager.snapshot();
  while(gpu.ready&&gpu.gpuBusyPercent>=35&&performance.now()<end){
    await delay(1100,undefined,{signal});
    gpu=manager.snapshot();
  }
  return gpu;
}

export async function leaseEdgeGpu(signal?:AbortSignal,timings?:GpuTimings,waitMs?:number){
  const manager=edgeGpu();
  if(!manager)return;
  const started=performance.now();
  const gpu=await warmSnapshot(manager,signal,waitMs);
  const {local}=await runEdge({sources:[],message:'',force:'admit',gpu},signal,'flow');
  if(timings)timings.gpuAdmission=Math.round(performance.now()-started);
  if(!local)throw Error('GPU 忙碌或記憶體不足，未啟動本機推理。');
  return manager.acquire(signal,timings);
}
