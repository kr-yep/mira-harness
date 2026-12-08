import {decodeUploadEnvelope} from '../knowledge/input-file-format.ts';

export type DocumentInputPolicy={maxBytes:number};
export type DecodedPdfInput={name:string;format:'.pdf';observedMediaType:string|null;bytes:Buffer;hash:string;validation:'header-only'};

/** Separate opt-in policy; legacy text policy and its identity stay unchanged. */
export function validateDocumentInputPolicy(value:unknown):asserts value is DocumentInputPolicy {
  if(!value||typeof value!=='object'||Array.isArray(value)||
    ![Object.prototype,null].includes(Object.getPrototypeOf(value)))throw Error('invalid-document-input-policy');
  const keys=Reflect.ownKeys(value),descriptor=Object.getOwnPropertyDescriptor(value,'maxBytes');
  if(keys.length!==1||keys[0]!=='maxBytes'||!descriptor||descriptor.get||descriptor.set||
    !Number.isSafeInteger(descriptor.value)||descriptor.value<=0)throw Error('invalid-document-input-policy');
}

/** Preserve binary bytes. The header is a bounded transport sniff, never proof of
 * a well-formed, unencrypted, safe or successfully parsed PDF. Parser validation
 * belongs to the admitted local document operation before accepting its bundle. */
export function decodePdfUpload(input:unknown,policy:DocumentInputPolicy):DecodedPdfInput {
  validateDocumentInputPolicy(policy);
  const value=decodeUploadEnvelope(input,{maxBytes:policy.maxBytes,allowedExtensions:['.pdf']});
  const header=value.bytes.subarray(0,1024).toString('latin1');
  if(!/%PDF-(?:1\.[0-7]|2\.0)(?=[\r\n\t ])/u.test(header))throw Error('input-file-not-pdf-header');
  return {name:value.name,format:'.pdf',observedMediaType:value.observedMediaType,bytes:value.bytes,hash:value.hash,validation:'header-only'};
}
