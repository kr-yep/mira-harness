"""Synthetic daemon acceptance: closing the launcher's Job must not kill Mira."""
import ctypes as C
import json
import os
from pathlib import Path
import sys
import time

sys.path.insert(0,str(Path(__file__).resolve().parents[2]/'scripts'/'document'))
import win_job as job

node,script,config,access,receipt,log=sys.argv[1:7]
deny_breakaway=len(sys.argv)>7 and sys.argv[7]=='deny-breakaway'
owner=job.OwnedJob(2*1024**3,16)
try:
    limits=job.EXTENDED_LIMIT()
    job._check(job.QueryInformationJobObject(owner._handle,9,C.byref(limits),C.sizeof(limits),None),'read test Job')
    if not deny_breakaway:
        limits.BasicLimitInformation.LimitFlags |= 0x800  # Only this synthetic launcher Job permits breakaway.
    job._check(job.SetInformationJobObject(owner._handle,9,C.byref(limits),C.sizeof(limits)),'allow daemon in test Job')
    with open(os.devnull,'rb') as inp,open(log,'wb') as out:
        process=owner.create_process([node,script,config,access,receipt],dict(os.environ),str(Path(config).parent),inp,out,out)
        deadline=time.monotonic()+25
        while not Path(receipt).exists():
            if process.poll() is not None:
                raise RuntimeError('launcher exited before readiness: '+Path(log).read_text(encoding='utf-8'))
            if time.monotonic()>deadline:
                raise TimeoutError('ready receipt missing')
            time.sleep(.05)
        ready=json.loads(Path(receipt).read_text(encoding='utf-8'))
        assert ready['state']=='running',ready
        # Real kernel Job close, not a mock or merely a normal parent exit.
        job._check(job.CloseHandle(owner._handle),'close launcher Job')
        owner._handle=None
        exit_code=process.wait(5)
        print(json.dumps({'launcherStopped':True,'launcherExitCode':exit_code,'denyBreakaway':deny_breakaway,'host':ready}))
finally:
    owner.close()
