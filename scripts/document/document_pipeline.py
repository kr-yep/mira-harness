"""Local pipeline run inside the owning Windows Job.

The host supplies this request; paths never come from a model tool.
This does not claim OCR/formula truth, authorization or model-visible acceptance.
"""
from __future__ import annotations

import hashlib
import importlib.metadata
import json
import os
from pathlib import Path
import re
import runpy
import stat
import sys

def exact(value, keys):
    if not isinstance(value, dict) or set(value) != set(keys):
        raise ValueError('unexpected pipeline fields')
    return value


def unique_pairs(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError('duplicate JSON field')
        result[key] = value
    return result


def digest(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def checked_file(path, root, cap):
    if not path.is_absolute() or path.is_symlink() or path.resolve(strict=True) != path:
        raise ValueError('pipeline path must be canonical regular local file')
    if not path.is_relative_to(root):
        raise ValueError('pipeline path escaped operation root')
    before = path.stat()
    if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1 or before.st_size > cap:
        raise ValueError('pipeline file kind/link/byte cap')
    return before


def load_request(path):
    with path.open('rb') as stream:
        payload = stream.read(65537)
    if len(payload) > 65536:
        raise ValueError('pipeline request size cap')
    request = json.loads(payload, object_pairs_hook=unique_pairs)
    exact(request, ['schema', 'operation', 'nonce', 'root', 'source', 'pages', 'profile', 'tool', 'cache'])
    if request['schema'] != 'mira-document-pipeline-v1' or not re.fullmatch(r'document-[0-9a-f]{64}', request['operation']):
        raise ValueError('invalid pipeline identity')
    if not isinstance(request['nonce'], str) or not re.fullmatch(r'[A-Za-z0-9-]{1,200}', request['nonce']):
        raise ValueError('invalid pipeline nonce')
    profile = exact(request['profile'], ['maxSourceBytes', 'maxTotalPages', 'maxSelectedPages', 'maxOutputBytes',
        'maxOutputFiles', 'maxImagePixels', 'threads', 'wallSeconds',
        'maxProcesses', 'maxMemoryBytes', 'maxWorkspaceBytes'])
    if any(type(value) is not int or value < 1 or value > 2**53-1 for value in profile.values()):
        raise ValueError('finite positive pipeline profile required')
    if profile['threads'] > 32 or profile['wallSeconds'] < 30:
        raise ValueError('profile not supported by the converter wrapper')
    pages = request['pages']
    if not isinstance(pages, list) or not pages or len(pages) > profile['maxSelectedPages'] or any(
            type(page) is not int or page < 1 or page > profile['maxTotalPages'] or
            index > 0 and page != pages[index-1]+1 for index, page in enumerate(pages)):
        raise ValueError('sorted contiguous original page range required')
    root = Path(request['root'])
    if not root.is_absolute() or root.resolve(strict=True) != root or not root.is_dir():
        raise ValueError('canonical operation root required')
    if path.resolve(strict=True) != root/'request.json':
        raise ValueError('request outside its exact operation root')
    source = exact(request['source'], ['path', 'sha256', 'bytes', 'originalName'])
    if source['path'] != str(root/'source.pdf') or type(source['bytes']) is not int or source['bytes'] < 1:
        raise ValueError('exact host-owned PDF copy required')
    if not isinstance(source['originalName'], str) or len(source['originalName']) > 240 or re.search(r'[\\/\x00-\x1f]', source['originalName']):
        raise ValueError('invalid original PDF name')
    if not isinstance(source['sha256'], str) or not re.fullmatch(r'[0-9a-f]{64}', source['sha256']):
        raise ValueError('raw source SHA256 required')
    source_stat = checked_file(root/'source.pdf', root, profile['maxSourceBytes'])
    if source_stat.st_size != source['bytes'] or digest(root/'source.pdf') != source['sha256']:
        raise ValueError('raw PDF identity mismatch')
    tool = exact(request['tool'], ['python', 'wrapper', 'doclingVersion'])
    if Path(tool['python']).resolve(strict=True) != Path(sys.executable).resolve(strict=True):
        raise ValueError('Python environment mismatch')
    if tool['doclingVersion'] != '2.133.0' or importlib.metadata.version('docling') != tool['doclingVersion']:
        raise ValueError('Docling route version changed')
    wrapper = Path(tool['wrapper'])
    if not wrapper.is_absolute() or wrapper.name != 'convert_pdf.py' or not wrapper.is_file():
        raise ValueError('converter wrapper not found')
    cache = exact(request['cache'], ['hub', 'formula'])
    if not isinstance(cache['hub'], str) or not Path(cache['hub']).is_absolute() or not Path(cache['hub']).is_dir():
        raise ValueError('model cache folder not found')
    if cache['formula'] is not False:
        # Formula enrichment is a separate opt-in route, not an undocumented
        # switch in the first converter profile. Its cached weights are retained.
        raise ValueError('this pinned route does not enable formula enrichment')
    if getattr(sys, '_mira_document_offline', None) != 'python-audit-v1' or os.environ.get('HF_HUB_OFFLINE') != '1':
        raise ValueError('offline guard missing')
    return request


def bounded_files(root, max_files):
    files = []; pending = [root]; entries = 0
    while pending:
        directory = pending.pop()
        with os.scandir(directory) as listing:
            for item in listing:
                entries += 1
                if entries > max_files*8+64:
                    raise ValueError('output traversal cap exceeded')
                if item.is_symlink() or Path(item.path).resolve(strict=True) != Path(item.path):
                    raise ValueError('output link/reparse path rejected')
                if item.is_dir(follow_symlinks=False):
                    pending.append(Path(item.path))
                elif item.is_file(follow_symlinks=False):
                    files.append(Path(item.path))
                    if len(files) > max_files:
                        raise ValueError('output file cap exceeded')
                else:
                    raise ValueError('unsupported output type')
    return sorted(files)


def validate_bundle(request):
    root=Path(request['root']); bundle=root/'bundle'; profile=request['profile']
    files=bounded_files(bundle,profile['maxOutputFiles']);total=0;manifest=[]
    for path in files:
        info=checked_file(path,bundle,profile['maxOutputBytes']-total);total+=info.st_size
        manifest.append({'path':path.relative_to(bundle).as_posix(),'bytes':info.st_size,'sha256':digest(path)})
    receipt_path=bundle/'conversion.json'
    with receipt_path.open('rb') as stream:
        payload=stream.read(65537)
    if len(payload)>65536:raise ValueError('conversion receipt cap exceeded')
    receipt=json.loads(payload,object_pairs_hook=unique_pairs)
    if receipt.get('status')!='converted_unverified' or receipt.get('source_sha256')!=request['source']['sha256'] or receipt.get('source')!=request['source']['path'] or receipt.get('converted_pages')!=request['pages'] or receipt.get('content_verified') is not False:
        raise ValueError('conversion receipt source/pages/status mismatch')
    actual=[entry for entry in manifest if entry['path']!='conversion.json']
    if receipt.get('outputs')!=actual:
        raise ValueError('output manifest incomplete, reordered or changed')
    if len([f for f in actual if f['path'].endswith('.md')])!=1 or len([f for f in actual if f['path'].endswith('.json')])!=1:
        raise ValueError('expected one Markdown and structured document')
    from PIL import Image
    images=[]
    for entry in actual:
        if not entry['path'].endswith('.png'):continue
        path=bundle/entry['path']
        with Image.open(path) as image:
            width,height=image.size
            if image.format!='PNG' or width<1 or height<1 or width*height>profile['maxImagePixels']:
                raise ValueError('image format/pixel cap')
            image.verify()
        with Image.open(path) as image:image.load()
        images.append(dict(entry,width=width,height=height))
    return {'schema':'mira-document-pipeline-result-v1','operation':request['operation'],'nonce':request['nonce'],
            'sourceHash':request['source']['sha256'],
            'status':'converted_unverified','contentVerified':False,'originalPages':request['pages'],
            'outputs':manifest,'images':images,'totalBytes':total}


def main():
    if len(sys.argv)!=2:raise ValueError('request path required')
    request=load_request(Path(sys.argv[1]));root=Path(request['root']);source=root/'source.pdf'
    import pypdfium2 as pdfium
    with source.open('rb') as stream:raw_source=stream.read(request['profile']['maxSourceBytes']+1)
    if len(raw_source)!=request['source']['bytes'] or hashlib.sha256(raw_source).hexdigest()!=request['source']['sha256']:
        raise ValueError('raw PDF changed before native parse')
    with pdfium.PdfDocument(raw_source) as pdf:
        if pdfium.raw.FPDF_GetSecurityHandlerRevision(pdf.raw)>=0:
            raise ValueError('encrypted PDF is not admitted by this route')
        pages=len(pdf)
        if pages<1 or pages>request['profile']['maxTotalPages'] or request['pages'][-1]>pages:
            raise ValueError('original PDF page count/selection exceeds profile')
    # All copying, native parsing, converter children and postprocessing occur
    # inside the owning Job and whole-pipeline deadline, not only CLI timeout.
    original_argv=sys.argv[:]
    sys.argv=[request['tool']['wrapper'],str(source),'--output',str(root/'bundle'),'--pages',
              str(request['pages'][0])+'-'+str(request['pages'][-1]),'--threads',str(request['profile']['threads']),
              '--timeout-seconds',str(request['profile']['wallSeconds'])]
    try:
        try:runpy.run_path(request['tool']['wrapper'],run_name='__main__')
        except SystemExit as result:
            if result.code not in (None,0):raise RuntimeError('local converter reported failure')
    finally:sys.argv=original_argv
    if digest(source)!=request['source']['sha256']:raise ValueError('source changed during pipeline')
    record=validate_bundle(request);record['totalOriginalPages']=pages
    with (root/'pipeline-result.json').open('x',encoding='utf8') as stream:
        stream.write(json.dumps(record,sort_keys=True,ensure_ascii=False)+'\n');stream.flush();os.fsync(stream.fileno())


if __name__=='__main__':
    main()
