import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {projectDoclingDocument,type Asset,type Limits,type ProjectedDocument} from './document-projection.ts';
import {documentDirectoryName} from './document-runner.ts';

export const defaultProjectionLimits:Limits={maxPages:8,maxElements:4096,maxTextBytes:1024*1024,maxImagePixels:16_000_000};
type PipelineResult={outputs:{path:string;bytes:number;sha256:string}[];images:{path:string;bytes:number;sha256:string;width:number;height:number}[]};
export type OpenDocument={id:string;directory:string;pages:number[];sourceSha256:string;markdown:string;projection:ProjectedDocument;
  imageFile:(image:Asset)=>string};

/** Reads a finished conversion straight from its folder: the Markdown, the structured JSON and the page images.
 * The same folder layout is used by conversions from earlier versions, so those stay readable. */
export class DocumentStore{
  private readonly cache=new Map<string,OpenDocument>();
  private readonly operations:string;
  private readonly limits:Limits;
  constructor(operations:string,limits:Limits){this.operations=operations;this.limits=limits;}
  private read<T>(file:string):T{
    try{return JSON.parse(fs.readFileSync(file,'utf8')) as T;}catch{throw Error('document-not-ready');}
  }
  open(id:string):OpenDocument{
    const cached=this.cache.get(id);if(cached)return cached;
    const directory=path.join(this.operations,documentDirectoryName(id)),bundle=path.join(directory,'bundle');
    const request=this.read<{pages:number[];root:string;source:{sha256:string}}>(path.join(directory,'request.json'));
    const result=this.read<PipelineResult>(path.join(directory,'pipeline-result.json'));
    const markdownFile=result.outputs.find(file=>file.path.endsWith('.md')),jsonFile=result.outputs.find(file=>file.path.endsWith('.json')&&file.path!=='conversion.json');
    if(!markdownFile||!jsonFile)throw Error('document-markdown-unavailable');
    // The converter wrote image links with the folder it ran in; request.json remembers that folder even if the state was moved.
    const assets:Asset[]=result.images.map(image=>({uri:pathToFileURL(path.join(request.root,'bundle',...image.path.split('/'))).href,
      path:image.path,sha256:image.sha256,bytes:image.bytes,width:image.width,height:image.height}));
    const projection=projectDoclingDocument(this.read(path.join(bundle,...jsonFile.path.split('/'))),
      {sourceHash:request.source.sha256,bundleHash:id.slice(9),pages:request.pages,assets,limits:this.limits});
    const open:OpenDocument={id,directory,pages:request.pages,sourceSha256:request.source.sha256,
      markdown:fs.readFileSync(path.join(bundle,...markdownFile.path.split('/')),'utf8'),projection,
      imageFile:image=>path.join(bundle,...image.path.split('/'))};
    if(this.cache.size>=8)this.cache.delete(this.cache.keys().next().value!);
    this.cache.set(id,open);return open;
  }
}
