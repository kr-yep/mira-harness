"""One-shot host-owned local document supervisor; never a model shell tool.

Owns the non-inherited Job handle outside its controlled pipeline. Parent pipe
EOF/cancel stops the Job; abrupt supervisor death triggers KILL_ON_JOB_CLOSE.
Only an actual empty Job AND retained root signal produce a stopped receipt.
"""
from __future__ import annotations

import ctypes
from ctypes import wintypes
import json
import msvcrt
import os
from pathlib import Path
import re
import sys
import time

from document_pipeline import unique_pairs
from win_job import OwnedJob


class OwnerPipe:
    """Poll the retained owner pipe without a daemon holding Python stdin's lock.

    A buffered daemon readline can fatally abort interpreter shutdown even after
    successful pipeline/tree receipts. Read only bytes PeekNamedPipe observed.
    """
    def __init__(self, request):
        self.request=request;self.fd=sys.stdin.fileno();self.buffer=b'';self.reason=None
        self.handle=msvcrt.get_osfhandle(self.fd)
        kernel=ctypes.WinDLL('kernel32',use_last_error=True)
        kind=kernel.GetFileType;kind.argtypes=[wintypes.HANDLE];kind.restype=wintypes.DWORD
        if kind(self.handle)!=3:raise ValueError('host control pipe required')
        self.peek=kernel.PeekNamedPipe
        self.peek.argtypes=[wintypes.HANDLE,ctypes.c_void_p,wintypes.DWORD,ctypes.c_void_p,
                            ctypes.POINTER(wintypes.DWORD),ctypes.c_void_p]
        self.peek.restype=wintypes.BOOL

    def poll(self):
        if self.reason is not None:return self.reason
        available=wintypes.DWORD()
        if not self.peek(self.handle,None,0,None,ctypes.byref(available),None):
            code=ctypes.get_last_error()
            if code in (109,232,233):self.reason='owner-pipe-closed';return self.reason
            raise ctypes.WinError(code,'owner control pipe query failed')
        if available.value:
            self.buffer+=os.read(self.fd,min(available.value,4097-len(self.buffer)))
            if len(self.buffer)>4096:raise ValueError('owner control cap exceeded')
            if b'\n' in self.buffer:
                line,rest=self.buffer.split(b'\n',1)
                value=json.loads(line,object_pairs_hook=unique_pairs)
                if rest or value!={'action':'cancel','operation':self.request['operation'],'nonce':self.request['nonce']}:
                    raise ValueError('invalid control owner')
                self.reason='owner-cancel'
        return self.reason


def write_once(path, value):
    with path.open('x', encoding='utf8') as stream:
        stream.write(json.dumps(value, sort_keys=True, ensure_ascii=False)+'\n')
        stream.flush(); os.fsync(stream.fileno())


def read_host_request(path):
    with path.open('rb') as stream: payload=stream.read(65537)
    if len(payload)>65536:
        raise ValueError('request exceeded cap')
    request=json.loads(payload,object_pairs_hook=unique_pairs)
    if not isinstance(request,dict) or request.get('schema')!='mira-document-pipeline-v1':
        raise ValueError('host document request required')
    root=Path(request['root'])
    if not root.is_absolute() or root.resolve(strict=True)!=root or path.resolve(strict=True)!=root/'request.json':
        raise ValueError('exact canonical request owner required')
    if not isinstance(request.get('operation'),str) or not re.fullmatch(r'document-[0-9a-f]{64}',request['operation']):
        raise ValueError('invalid operation id')
    if not isinstance(request.get('nonce'),str) or not re.fullmatch(r'[A-Za-z0-9-]{1,200}',request['nonce']):
        raise ValueError('invalid operation nonce')
    profile=request.get('profile')
    if not isinstance(profile,dict) or any(type(v) is not int or v<1 or v>2**53-1 for v in profile.values()):
        raise ValueError('finite integer profile required')
    required=['wallSeconds','maxMemoryBytes','maxProcesses','maxWorkspaceBytes','maxOutputFiles','threads']
    if any(key not in profile for key in required) or profile['wallSeconds']<30 or profile['threads']>32:
        raise ValueError('missing/unsupported local process profile')
    return request


def child_environment(request):
    root=Path(request['root']);scripts=Path(__file__).resolve().parent
    hub=Path(request['cache']['hub']).resolve(strict=True)
    if not hub.is_absolute():raise ValueError('absolute model cache folder required')
    # New empty per-operation settings directories avoid implicit user secrets.
    for name in ['temp','home','appdata','localappdata','mpl']:
        (root/name).mkdir(exist_ok=False)
    system=os.environ.get('SystemRoot')
    if not system or not Path(system).is_absolute() or not (Path(system)/'System32').is_dir():
        raise ValueError('Windows system environment unavailable')
    threads=str(request['profile']['threads'])
    return {'SystemRoot':system,'WINDIR':system,
        'PATH':str(Path(sys.executable).parent)+';'+str(Path(system)/'System32'),
        'TEMP':str(root/'temp'),'TMP':str(root/'temp'),'USERPROFILE':str(root/'home'),
        'APPDATA':str(root/'appdata'),'LOCALAPPDATA':str(root/'localappdata'),'MPLCONFIGDIR':str(root/'mpl'),
        'HF_HOME':str(hub.parent),'HF_HUB_CACHE':str(hub),'HF_HUB_OFFLINE':'1',
        'HF_DATASETS_OFFLINE':'1','TRANSFORMERS_OFFLINE':'1','HF_HUB_DISABLE_IMPLICIT_TOKEN':'1',
        'PYTHONPATH':str(scripts/'offline'),'MIRA_DOCUMENT_OFFLINE':'1',
        'PYTHONNOUSERSITE':'1','PYTHONDONTWRITEBYTECODE':'1','PYTHONUTF8':'1','PYTHONIOENCODING':'utf-8',
        'OMP_NUM_THREADS':threads,'OPENBLAS_NUM_THREADS':threads,'MKL_NUM_THREADS':threads,'NUMEXPR_NUM_THREADS':threads}


def workspace_usage(root, max_files):
    count=0;total=0;output_bytes=0;output_files=0;pending=[root]
    while pending:
        directory=pending.pop()
        try:listing=os.scandir(directory)
        except FileNotFoundError:
            # The wrapper owns and removes its temporary alias directory. A
            # disappeared nested directory is not a failed whole pipeline;
            # disappearance of the operation root still fails closed.
            if directory==root:raise
            continue
        with listing:
            for entry in listing:
                count+=1
                if count>max_files*8+64:raise ValueError('workspace traversal cap exceeded')
                path=Path(entry.path)
                try:resolved=path.resolve(strict=True);info=entry.stat(follow_symlinks=False)
                except FileNotFoundError:continue
                if entry.is_symlink() or resolved!=path:
                    # Retain the offending entry for diagnosis, but never expose
                    # the absolute host path or a resolved external target.
                    raise ValueError('workspace link/reparse rejected: '+json.dumps(path.relative_to(root).as_posix(),ensure_ascii=True))
                if entry.is_dir(follow_symlinks=False):pending.append(Path(entry.path))
                elif entry.is_file(follow_symlinks=False):
                    total+=info.st_size
                    if path.is_relative_to(root/'bundle'):
                        output_files+=1;output_bytes+=info.st_size
                else:raise ValueError('unsupported workspace type')
    return {'workspaceBytes':total,'outputBytes':output_bytes,'outputFiles':output_files}


def main():
    if len(sys.argv)!=2:raise ValueError('request path required')
    request_path=Path(sys.argv[1])
    request=read_host_request(request_path);root=Path(request['root']);profile=request['profile']
    # Exclusive persistent claim prevents this standalone driver from replaying
    # its own request. WorkAuthority remains the actual admission/effect owner.
    write_once(root/'supervisor-claim.json',{'operation':request['operation'],'nonce':request['nonce'],
        'supervisorPid':os.getpid(),'claimedAt':time.time()})
    controls=OwnerPipe(request);stop_reason=[None]
    started=time.monotonic();job=None;process=None;snapshot=None;root_exit=None;error=None;complete=False
    try:
        environment=child_environment(request)
        job=OwnedJob(profile['maxMemoryBytes'],profile['maxProcesses'])
        stop_reason[0]=controls.poll()
        if stop_reason[0] is not None:
            snapshot=job.snapshot()
        else:
            with open(os.devnull,'rb') as input_file,(root/'pipeline.log').open('xb') as log:
                process=job.create_process([sys.executable,'-B','-X','utf8',str(Path(__file__).with_name('document_pipeline.py')),
                    str(request_path)],env=environment,cwd=str(root),stdin=input_file,stdout=log,stderr=log)
                print(json.dumps({'event':'pipeline-started','operation':request['operation'],
                    'nonce':request['nonce'],'pid':process.pid}),flush=True)
                while True:
                    root_exit=process.poll();snapshot=job.snapshot()
                    stop_reason[0]=controls.poll()
                    if stop_reason[0] is not None:break
                    if time.monotonic()-started>=profile['wallSeconds']:
                        stop_reason[0]='whole-pipeline-deadline';break
                    usage=workspace_usage(root,profile['maxOutputFiles'])
                    if usage['workspaceBytes']>profile['maxWorkspaceBytes']:
                        stop_reason[0]='workspace-byte-cap';break
                    if usage['outputBytes']>profile['maxOutputBytes']:
                        stop_reason[0]='output-byte-cap';break
                    if usage['outputFiles']>profile['maxOutputFiles']:
                        stop_reason[0]='output-file-cap';break
                    if root_exit is not None and snapshot['state']=='tree-stopped':
                        complete=root_exit==0 and (root/'pipeline-result.json').is_file();break
                    time.sleep(.05)
        if not snapshot or snapshot['state']!='tree-stopped':
            snapshot=job.terminate_and_wait(5)
            if process:root_exit=process.poll()
    except BaseException as exc:
        error=type(exc).__name__+': '+str(exc)
        if job:
            try:
                snapshot=job.terminate_and_wait(5)
                if process:root_exit=process.poll()
            except BaseException as stop_error:
                snapshot=None;error+='; stop: '+type(stop_error).__name__+': '+str(stop_error)
    finally:
        if job:
            try:job.close()
            except BaseException as close_error:
                complete=False;error=(error or '')+'; close: '+type(close_error).__name__+': '+str(close_error)
    tree_confirmed=bool(snapshot and snapshot['state']=='tree-stopped')
    if not tree_confirmed:complete=False
    if complete and stop_reason[0] is not None:complete=False
    if complete:
        try:
            with (root/'pipeline-result.json').open('rb') as stream:result_bytes=stream.read(65537)
            if len(result_bytes)>65536:raise ValueError('pipeline result byte cap')
        except BaseException as result_error:
            complete=False;error=(error or '')+'; result: '+type(result_error).__name__+': '+str(result_error)
    record={'schema':'mira-document-supervisor-v1','operation':request['operation'],'nonce':request['nonce'],
        'treeStatus':'confirmed' if tree_confirmed else 'unknown',
        'pipelineComplete':complete,'rootExit':root_exit,'snapshot':snapshot,'stopReason':stop_reason[0],
        'error':error,'elapsedSeconds':round(time.monotonic()-started,3),
        'workspaceCap':'monitored bound; one polling interval can overshoot, not OS disk quota'}
    write_once(root/'supervisor-result.json',record)
    print(json.dumps(record,ensure_ascii=False),flush=True)
    return 0 if complete else 2 if tree_confirmed else 3


if __name__=='__main__':raise SystemExit(main())
