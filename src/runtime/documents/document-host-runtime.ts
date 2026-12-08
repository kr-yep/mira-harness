import path from 'node:path';
import {DocumentRunner,defaultDocumentLimits,type DocumentLimits,type DocumentProcesses} from './document-runner.ts';
import {DocumentStore,defaultProjectionLimits} from './document-store.ts';
import type {MainDocumentFactory} from './document-tools.ts';

type Entry={role?:string;path?:string;root?:string};
const object=(value:unknown):Record<string,unknown>=>value&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:{};
const text=(value:unknown)=>typeof value==='string'&&value.trim()?value:undefined;
function number(value:unknown,fallback:number,name:string):number{
  if(value===undefined)return fallback;
  if(!Number.isSafeInteger(value)||Number(value)<1)throw Error('invalid-document-setting-'+name);
  return Number(value);
}

/** The documents block of the host profile. It names where the converter lives; nothing here is checked until the first conversion.
 * Profiles written by earlier versions still load: their hash lists (runtime, toolchain, cache files) are ignored,
 * and the python launcher, converter and cache folder are read from them when the new keys are absent. */
export function createDocumentHostRuntime(raw:unknown,directory:string,processes:DocumentProcesses):MainDocumentFactory{
  const config=object(raw),tools=(object(config.toolchain).files as Entry[]|undefined)??[],cache=object(config.cache),
    cached=(cache.files as Entry[]|undefined)??[];
  const python=text(config.python)??tools.find(entry=>entry.role==='python-launcher')?.path,
    converter=text(config.converter)??tools.find(entry=>entry.role==='converter')?.path,
    hub=text(cache.hub)??cached.find(entry=>entry.role==='layout-ref')?.root;
  const pipeline=object(object(config.profile).pipeline),limits={} as DocumentLimits;
  for(const key of Object.keys(defaultDocumentLimits) as (keyof DocumentLimits)[])limits[key]=number(pipeline[key],defaultDocumentLimits[key],key);
  const projection={...defaultProjectionLimits};
  const bundleLimits=object(object(config.bundle).limits);
  for(const key of Object.keys(projection) as (keyof typeof projection)[])projection[key]=number(bundleLimits[key],projection[key],key);
  const maxResponseBytes=number(config.maxResponseBytes,20000,'maxResponseBytes'),maxImageBytes=number(config.maxImageBytes,8*1024*1024,'maxImageBytes');
  const runnerConfig={directory,python:python??'',converter:converter??'',hub:hub??'',limits,
    maxLogBytes:number(config.maxLogBytes,1024*1024,'maxLogBytes'),stopGraceMs:number(config.stopGraceMs,3000,'stopGraceMs'),
    maxPathChars:number(config.maxPathChars,259,'maxPathChars')};
  const store=new DocumentStore(path.join(directory,'operations'),projection);
  return {maxResponseBytes,maxImageBytes,artifactLimits:{maxBytes:Math.min(maxImageBytes,8*1024*1024)},
    open:()=>({runner:new DocumentRunner(runnerConfig,processes),store})};
}
