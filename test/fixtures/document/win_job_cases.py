"""Finite real Windows process fixtures; only synthetic local data."""
import ctypes as C
from ctypes import wintypes as W
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest

REPO = Path(__file__).resolve().parents[3]
sys.path.insert(0,str(REPO/'scripts'/'document'))
import win_job as job

EXE = str(Path(sys._base_executable).resolve())
HERE = str(Path(__file__).resolve())
ENV = dict(os.environ)
ENV['PYTHONIOENCODING'] = 'utf-8'
ENV['PYTHONDONTWRITEBYTECODE'] = '1'
MEMORY = 512*1024*1024

def write(path,data):
    Path(path).write_text(json.dumps(data,ensure_ascii=False),encoding='utf-8')

def wait_file(path,timeout=10):
    deadline = time.monotonic()+timeout
    while time.monotonic()<deadline:
        try:
            return json.loads(Path(path).read_text(encoding='utf-8'))
        except (FileNotFoundError,json.JSONDecodeError):
            time.sleep(.01)
    raise TimeoutError('fixture receipt absent: '+str(path))

def child_mode(mode,args):
    if mode == 'leaf':
        write(args[0],{'pid':os.getpid()})
        time.sleep(30)  # finite emergency ceiling even if owner disappears
    elif mode == 'tree':
        child = subprocess.Popen([EXE,HERE,'leaf',args[0]],env=ENV,
                                 stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,
                                 close_fds=True,creationflags=job.CREATE_NO_WINDOW)
        try:
            wait_file(args[0])
            write(args[1],{'pid':os.getpid(),'child_pid':child.pid})
            if args[2] == 'exit':
                return  # deliberately let descendant outlive root, bounded leaf
            child.wait(timeout=30)
        finally:
            if args[2] != 'exit' and child.poll() is None:
                child.terminate()
                child.wait(timeout=5)
    elif mode == 'echo':
        text = sys.stdin.buffer.read().decode('utf-8')
        print(json.dumps({'args':args,'env':os.environ.get('MIRA_UNICODE'),'input':text},ensure_ascii=False))
        print('錯誤流 😀',file=sys.stderr)
    elif mode == 'allocate':
        try:
            bytearray(128*1024*1024)
        except MemoryError:
            print('job-memory-denied')
            return
        raise AssertionError('allocation escaped configured job memory limit')
    elif mode == 'sentinel':
        # Numeric values can alias an unrelated child handle. Signal the exact
        # event object; only observation on the parent's original object counts.
        set_event=job._api('SetEvent',W.BOOL,W.HANDLE)
        print(json.dumps({'set_event':bool(set_event(int(args[0])))}))
    elif mode == 'supervisor':
        root = Path(args[0])
        with open(os.devnull,'rb') as inp,open(root/'log','wb') as out:
            with job.OwnedJob(MEMORY,8) as owner:
                process=owner.create_process([EXE,HERE,'tree',str(root/'leaf.json'),str(root/'root.json'),'stay'],ENV,str(root),inp,out,out)
                leaf,actual=wait_file(root/'leaf.json'),wait_file(root/'root.json')
                write(root/'supervisor.json',{'pid':os.getpid(),'root_pid':process.pid,'actual_root':actual['pid'],'leaf_pid':leaf['pid'], 'snapshot':owner.snapshot()})
                deadline=time.monotonic()+25
                while time.monotonic()<deadline:
                    if (root/'crash').exists():
                        os._exit(77)  # bypass finally/context cleanup: OS closes handle
                    time.sleep(.01)
                owner.terminate_and_wait(5)
    else:
        raise ValueError(mode)

class WinJobTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory(prefix='mira-win-job-')
        self.root=Path(self.temp.name).resolve()
        self.inp=open(os.devnull,'rb')
        self.out=open(self.root/'out','w+b')
        self.err=open(self.root/'err','w+b')
        self.owners=[]

    def tearDown(self):
        for owner in self.owners:
            if owner._handle:
                owner.terminate_and_wait(5)
            owner.close()
        self.inp.close(); self.out.close(); self.err.close()
        # Explicit resolved target fence before recursive Windows temp cleanup.
        actual=self.root.resolve(strict=True)
        self.assertEqual(actual,self.root)
        self.assertEqual(actual.parent,Path(tempfile.gettempdir()).resolve())
        self.assertTrue(actual.name.startswith('mira-win-job-'))
        deadline=time.monotonic()+5
        while True:
            try:
                self.temp.cleanup()
                break
            except PermissionError:
                if time.monotonic()>=deadline:
                    raise
                time.sleep(.01) # kernel teardown can briefly retain stdio files

    def owner(self,processes=8,memory=MEMORY):
        owner=job.OwnedJob(memory,processes)
        self.owners.append(owner)
        return owner

    def spawn(self,owner,args):
        return owner.create_process([EXE,HERE,*args],ENV,str(self.root),self.inp,self.out,self.err)

    def test_descendant_job_and_root_exit_distinct(self):
        owner=self.owner()
        root=self.spawn(owner,['tree',str(self.root/'leaf.json'),str(self.root/'root.json'),'exit'])
        leaf=wait_file(self.root/'leaf.json')
        self.assertEqual(root.wait(10),0)
        observation=owner.snapshot()
        self.assertEqual(observation['state'],'running')
        self.assertGreaterEqual(observation['active_processes'],1)
        self.assertGreaterEqual(observation['total_processes'],2)
        self.assertGreater(observation['peak_job_memory_bytes'],0)
        self.assertGreater(observation['peak_process_memory_bytes'],0)
        self.assertGreater(leaf['pid'],0)
        self.assertEqual(owner.terminate_and_wait(5)['state'],'tree-stopped')

    def test_timeout_and_cancellation_confirm_whole_empty(self):
        owner=self.owner()
        root=self.spawn(owner,['tree',str(self.root/'leaf.json'),str(self.root/'root.json'),'stay'])
        wait_file(self.root/'root.json')
        with self.assertRaises(TimeoutError):
            root.wait(.001)
        stopped=owner.terminate_and_wait(5)
        self.assertEqual(stopped['active_processes'],0)
        self.assertIsNotNone(root.poll())
        with self.assertRaisesRegex(RuntimeError,'prohibited'):
            self.spawn(owner,['echo'])
        self.assertEqual(owner.terminate_and_wait(5)['state'],'tree-stopped')

    def test_unicode_argv_env_and_explicit_stdio(self):
        owner=self.owner()
        values=['臺灣 😀','a"b','trailing\\','', '兩 個字']
        env={**ENV,'MIRA_UNICODE':'環境😀繁體'}
        input_path=self.root/'input'
        input_path.write_bytes('原始輸入 😀'.encode('utf-8'))
        with open(input_path,'rb') as inp:
            child=owner.create_process([EXE,HERE,'echo',*values],env,str(self.root),inp,self.out,self.err)
            self.assertEqual(child.wait(10),0)
        self.out.seek(0); self.err.seek(0)
        receipt=json.loads(self.out.read().decode('utf-8'))
        self.assertEqual(receipt,{'args':values,'env':env['MIRA_UNICODE'],'input':'原始輸入 😀'})
        self.assertIn('錯誤流 😀',self.err.read().decode('utf-8'))
        self.assertEqual(owner.terminate_and_wait(5)['state'],'tree-stopped')

    def test_exact_handle_allowlist_and_noninheritable_job(self):
        owner=self.owner()
        get_info=job._api('GetHandleInformation',W.BOOL,W.HANDLE,C.POINTER(W.DWORD))
        flags=W.DWORD()
        job._check(get_info(owner._handle,C.byref(flags)),'job flags')
        self.assertEqual(flags.value & 1,0)
        event_api=job._api('CreateEventW',W.HANDLE,C.c_void_p,W.BOOL,W.BOOL,W.LPCWSTR)
        set_info=job._api('SetHandleInformation',W.BOOL,W.HANDLE,W.DWORD,W.DWORD)
        event=event_api(None,True,False,None)
        job._check(event,'event')
        try:
            job._check(set_info(event,1,1),'inheritable sentinel')
            process=self.spawn(owner,['sentinel',str(event)])
            self.assertEqual(process.wait(10),0)
            self.assertEqual(job.WaitForSingleObject(event,0),job.WAIT_TIMEOUT)
            # Positive control verifies the original event does signal under
            # ordinary inheritance; rejecting a numeric alias alone is weaker.
            control=subprocess.Popen([EXE,HERE,'sentinel',str(event)],env=ENV,close_fds=False,
                                     stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,
                                     creationflags=job.CREATE_NO_WINDOW)
            try:
                self.assertEqual(control.wait(timeout=10),0)
                self.assertEqual(job.WaitForSingleObject(event,0),job.WAIT_OBJECT_0)
            finally:
                if control.poll() is None:
                    control.kill(); control.wait(timeout=5)
        finally:
            job.CloseHandle(event)

    def test_validation_fails_before_launch(self):
        for memory,count in [(0,1),(True,1),(MEMORY,0),(MEMORY,-1),(float('inf'),2),(MEMORY,2**32)]:
            with self.assertRaises(ValueError):
                job.OwnedJob(memory,count)
        owner=self.owner()
        base=([EXE,HERE,'echo'],ENV,str(self.root),self.inp,self.out,self.err)
        variants=[(['python.exe'],ENV,str(self.root)), ([str(self.root/'missing.exe')],ENV,str(self.root)),
                  ([EXE,'bad\0arg'],ENV,str(self.root)), ([EXE,'\ud800'],ENV,str(self.root)),
                  ([EXE],{'bad=key':'x'},str(self.root)), ([EXE],{'Path':'x','PATH':'y'},str(self.root)),
                  ([EXE],{'x':'\0'},str(self.root)), ([EXE],None,str(self.root)),
                  ([EXE],ENV,'relative'), ([EXE],ENV,str(self.root/'missing'))]
        for argv,env,cwd in variants:
            with self.assertRaises(ValueError):
                owner.create_process(argv,env,cwd,*base[3:])
        self.assertEqual(owner.snapshot()['total_processes'],0)
        for timeout in (-1,float('nan'),float('inf'),True,86401):
            with self.assertRaises(ValueError):
                owner.terminate_and_wait(timeout)
        self.assertEqual(owner.snapshot()['total_processes'],0)

    def test_query_and_deadline_failures_never_report_stopped(self):
        owner=self.owner()
        query=job.QueryInformationJobObject
        try:
            def fail(*args):
                C.set_last_error(6)
                return 0
            job.QueryInformationJobObject=fail
            with self.assertRaisesRegex(OSError,'unknown'):
                owner.snapshot()
            with self.assertRaisesRegex(OSError,'unknown'):
                owner.terminate_and_wait(1)
        finally:
            job.QueryInformationJobObject=query
        owner2=self.owner()
        snapshot=owner2.snapshot
        try:
            owner2.snapshot=lambda:{'active_processes':1,'state':'running'}
            with self.assertRaisesRegex(TimeoutError,'unknown'):
                owner2.terminate_and_wait(0)
        finally:
            owner2.snapshot=snapshot
        self.assertEqual(owner2.terminate_and_wait(5)['state'],'tree-stopped')

    def test_zero_accounting_with_unsignaled_root_is_not_stopped(self):
        owner=self.owner()
        process=self.spawn(owner,['echo'])
        process.wait(10)
        self.assertEqual(owner.terminate_and_wait(5)['state'],'tree-stopped')
        wait=job.WaitForSingleObject
        try:
            job.WaitForSingleObject=lambda handle,timeout: job.WAIT_TIMEOUT if handle == process._handle else wait(handle,timeout)
            observation=owner.snapshot()
            self.assertEqual(observation['active_processes'],0)
            self.assertFalse(observation['roots_signaled'])
            self.assertEqual(observation['state'],'running')
            with self.assertRaises(TimeoutError):
                owner.terminate_and_wait(0)
        finally:
            job.WaitForSingleObject=wait
        self.assertTrue(owner.snapshot()['roots_signaled'])
        self.assertEqual(owner.snapshot()['state'],'tree-stopped')

    def test_real_active_process_limit(self):
        owner=self.owner(1)
        process=self.spawn(owner,['tree',str(self.root/'leaf.json'),str(self.root/'root.json'),'stay'])
        self.assertNotEqual(process.wait(10),0) # descendant creation denied by kernel
        self.assertFalse((self.root/'leaf.json').exists())
        self.assertEqual(owner.terminate_and_wait(5)['active_processes'],0)

    def test_real_job_memory_limit(self):
        owner=self.owner(memory=64*1024*1024)
        process=self.spawn(owner,['allocate'])
        self.assertEqual(process.wait(10),0)
        self.out.seek(0)
        self.assertIn(b'job-memory-denied',self.out.read())
        self.assertEqual(owner.terminate_and_wait(5)['active_processes'],0)

    def test_repeated_failed_create_success_and_constructor_no_handle_leak(self):
        count_api=job._api('GetProcessHandleCount',W.BOOL,W.HANDLE,C.POINTER(W.DWORD))
        def handles():
            count=W.DWORD()
            job._check(count_api(job.GetCurrentProcess(),C.byref(count)),'count handles')
            return count.value
        owner=self.owner()
        bad=self.root/'not-pe.exe'
        bad.write_bytes(b'not an executable')
        # One-time invalid-image handle increase also occurs with stdlib
        # subprocess and no Job primitive; exact OS/runtime cause is unresolved.
        # Establish that baseline, then demand exact zero growth on every retry.
        with self.assertRaises(OSError):
            owner.create_process([str(bad)],ENV,str(self.root),self.inp,self.out,self.err)
        before=handles()
        for _ in range(20):
            with self.assertRaises(OSError):
                owner.create_process([str(bad)],ENV,str(self.root),self.inp,self.out,self.err)
            self.assertEqual(handles(),before,'failed CreateProcess retry leaked handles')
        for _ in range(5):
            process=self.spawn(owner,['echo'])
            self.assertEqual(process.wait(10),0)
            process.close()
        self.assertEqual(handles(),before,'successful process retries leaked handles')
        setter=job.SetInformationJobObject
        try:
            def fail(*args):
                C.set_last_error(87)
                return 0
            job.SetInformationJobObject=fail
            for _ in range(20):
                with self.assertRaises(OSError):
                    job.OwnedJob(MEMORY,1)
        finally:
            job.SetInformationJobObject=setter
        self.assertEqual(handles(),before)
        owner.close(); owner.close()
        with self.assertRaisesRegex(RuntimeError,'unknown'):
            owner.snapshot()

    def supervisor_death(self,crash):
        supervisor=subprocess.Popen([EXE,HERE,'supervisor',str(self.root)],env=ENV,
                                    stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.PIPE,
                                    creationflags=job.CREATE_NO_WINDOW)
        opened=[]
        open_process=job._api('OpenProcess',W.HANDLE,W.DWORD,W.BOOL,W.DWORD)
        terminate=job._api('TerminateProcess',W.BOOL,W.HANDLE,W.UINT)
        try:
            receipt=wait_file(self.root/'supervisor.json')
            self.assertGreaterEqual(receipt['snapshot']['active_processes'],2)
            # Retain exact kernel process objects while owner is still live.
            for pid in set([receipt['root_pid'],receipt['actual_root'],receipt['leaf_pid']]):
                handle=open_process(0x100000|0x1,False,pid)
                job._check(handle,'OpenProcess exact fixture child')
                opened.append(handle)
                self.assertEqual(job.WaitForSingleObject(handle,0),job.WAIT_TIMEOUT)
            if crash:
                (self.root/'crash').write_text('crash',encoding='ascii')
                self.assertEqual(supervisor.wait(timeout=10),77)
            else:
                supervisor.kill() # Popen retains original supervisor HANDLE
                supervisor.wait(timeout=10)
            for handle in opened:
                self.assertEqual(job.WaitForSingleObject(handle,5000),job.WAIT_OBJECT_0)
        finally:
            if supervisor.poll() is None:
                supervisor.kill(); supervisor.wait(timeout=10)
            for handle in opened:
                if job.WaitForSingleObject(handle,0) == job.WAIT_TIMEOUT:
                    terminate(handle,1)
                    job.WaitForSingleObject(handle,5000)
                job.CloseHandle(handle)
            if supervisor.stderr:
                supervisor.stderr.close()

    def test_unexpected_supervisor_hard_exit_kills_live_tree(self):
        self.supervisor_death(True)

    def test_external_supervisor_termination_kills_live_tree(self):
        self.supervisor_death(False)

if __name__ == '__main__':
    if len(sys.argv)>1 and sys.argv[1] != 'test':
        child_mode(sys.argv[1],sys.argv[2:])
    else:
        unittest.main(argv=[sys.argv[0]],verbosity=2)
