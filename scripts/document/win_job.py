"""Windows local process ownership, not a security or network sandbox.

OwnedJob(memory_bytes, process_count) is a context manager. create_process takes
an explicit absolute local .exe argv, complete env dict, absolute cwd, and three
open files/fds. No shell, ambient env, or ambient standard handles are used.
OwnedProcess.poll()/wait(timeout=30) observe the retained process HANDLE, not PID.
snapshot() requires active_processes == 0 and retained roots signaled for tree-stopped.
terminate_and_wait(timeout) seals launch and returns that observation or raises;
close() triggers kill-on-last-handle-close but is NOT a stopped observation.

Requires Windows 10+ JOB_LIST support. Fail closed, never suspended-then-assign.
The caller owns stdio files. The job owns only duplicate stdio/process/job handles.
Serialize unrelated legacy inheriting launches externally: transient inheritable
stdio duplicates can be visible to such launches; our HANDLE_LIST is exact.
"""
import ctypes as C
from ctypes import wintypes as W
import math
import ntpath
import os
import subprocess
import threading
import time

if os.name != 'nt':
    raise ImportError('win_job unavailable: Windows 10+ is required')
import msvcrt

# Microsoft win32metadata SDK winnt.h / WinBase.h (see integration findings).
JOB_OBJECT_LIMIT_ACTIVE_PROCESS = 0x8
JOB_OBJECT_LIMIT_JOB_MEMORY = 0x200
JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000
PROC_THREAD_ATTRIBUTE_HANDLE_LIST = 0x20002
PROC_THREAD_ATTRIBUTE_JOB_LIST = 0x2000D
EXTENDED_STARTUPINFO_PRESENT = 0x80000
CREATE_UNICODE_ENVIRONMENT = 0x400
CREATE_NO_WINDOW = 0x08000000
STARTF_USESTDHANDLES = 0x100
WAIT_OBJECT_0, WAIT_TIMEOUT = 0, 258
SIZE_T = C.c_size_t

class BASIC_LIMIT(C.Structure):
    _fields_ = [('PerProcessUserTimeLimit', C.c_longlong), ('PerJobUserTimeLimit', C.c_longlong),
                ('LimitFlags', W.DWORD), ('MinimumWorkingSetSize', SIZE_T), ('MaximumWorkingSetSize', SIZE_T),
                ('ActiveProcessLimit', W.DWORD), ('Affinity', SIZE_T), ('PriorityClass', W.DWORD), ('SchedulingClass', W.DWORD)]

class IO_COUNTERS(C.Structure):
    _fields_ = [(name, C.c_ulonglong) for name in ('ReadOperationCount','WriteOperationCount','OtherOperationCount','ReadTransferCount','WriteTransferCount','OtherTransferCount')]

class EXTENDED_LIMIT(C.Structure):
    _fields_ = [('BasicLimitInformation', BASIC_LIMIT), ('IoInfo', IO_COUNTERS), ('ProcessMemoryLimit', SIZE_T),
                ('JobMemoryLimit', SIZE_T), ('PeakProcessMemoryUsed', SIZE_T), ('PeakJobMemoryUsed', SIZE_T)]

class BASIC_ACCOUNTING(C.Structure):
    _fields_ = [(name,C.c_longlong) for name in ('TotalUserTime','TotalKernelTime','ThisPeriodTotalUserTime','ThisPeriodTotalKernelTime')] + \
               [(name,W.DWORD) for name in ('TotalPageFaultCount','TotalProcesses','ActiveProcesses','TotalTerminatedProcesses')]

class STARTUPINFO(C.Structure):
    _fields_ = [('cb',W.DWORD), ('lpReserved',W.LPWSTR), ('lpDesktop',W.LPWSTR), ('lpTitle',W.LPWSTR)] + \
               [(name,W.DWORD) for name in ('dwX','dwY','dwXSize','dwYSize','dwXCountChars','dwYCountChars','dwFillAttribute','dwFlags')] + \
               [('wShowWindow',W.WORD),('cbReserved2',W.WORD),('lpReserved2',C.POINTER(W.BYTE)),
                ('hStdInput',W.HANDLE),('hStdOutput',W.HANDLE),('hStdError',W.HANDLE)]

class STARTUPINFOEX(C.Structure):
    _fields_ = [('StartupInfo',STARTUPINFO),('lpAttributeList',C.c_void_p)]

class PROCESS_INFORMATION(C.Structure):
    _fields_ = [('hProcess',W.HANDLE),('hThread',W.HANDLE),('dwProcessId',W.DWORD),('dwThreadId',W.DWORD)]

kernel32 = C.WinDLL('kernel32', use_last_error=True)
def _api(name, restype, *args):
    fn = getattr(kernel32,name)
    fn.argtypes, fn.restype = args, restype
    return fn

CreateJobObject = _api('CreateJobObjectW',W.HANDLE,C.c_void_p,W.LPCWSTR)
SetInformationJobObject = _api('SetInformationJobObject',W.BOOL,W.HANDLE,C.c_int,C.c_void_p,W.DWORD)
QueryInformationJobObject = _api('QueryInformationJobObject',W.BOOL,W.HANDLE,C.c_int,C.c_void_p,W.DWORD,C.POINTER(W.DWORD))
TerminateJobObject = _api('TerminateJobObject',W.BOOL,W.HANDLE,W.UINT)
CloseHandle = _api('CloseHandle',W.BOOL,W.HANDLE)
GetCurrentProcess = _api('GetCurrentProcess',W.HANDLE)
DuplicateHandle = _api('DuplicateHandle',W.BOOL,W.HANDLE,W.HANDLE,W.HANDLE,C.POINTER(W.HANDLE),W.DWORD,W.BOOL,W.DWORD)
GetFileType = _api('GetFileType',W.DWORD,W.HANDLE)
InitializeAttributes = _api('InitializeProcThreadAttributeList',W.BOOL,C.c_void_p,W.DWORD,W.DWORD,C.POINTER(SIZE_T))
UpdateAttribute = _api('UpdateProcThreadAttribute',W.BOOL,C.c_void_p,W.DWORD,SIZE_T,C.c_void_p,SIZE_T,C.c_void_p,C.c_void_p)
DeleteAttributes = _api('DeleteProcThreadAttributeList',None,C.c_void_p)
CreateProcess = _api('CreateProcessW',W.BOOL,W.LPCWSTR,W.LPWSTR,C.c_void_p,C.c_void_p,W.BOOL,W.DWORD,C.c_void_p,W.LPCWSTR,C.POINTER(STARTUPINFOEX),C.POINTER(PROCESS_INFORMATION))
WaitForSingleObject = _api('WaitForSingleObject',W.DWORD,W.HANDLE,W.DWORD)
GetExitCodeProcess = _api('GetExitCodeProcess',W.BOOL,W.HANDLE,C.POINTER(W.DWORD))

def _check(ok, operation):
    if not ok:
        raise C.WinError(C.get_last_error(), operation)

def _positive(value, maximum, name):
    if type(value) is not int or not 0 < value <= maximum:
        raise ValueError(name + ' must be a finite positive integer within ABI range')
    return value

def _timeout(value):
    if type(value) not in (int,float) or not math.isfinite(value) or not 0 <= value <= 86400:
        raise ValueError('timeout must be finite seconds in [0,86400]')
    return float(value)

def _string(value, name):
    if type(value) is not str or '\0' in value:
        raise ValueError(name + ' must be a NUL-free string')
    try:
        value.encode('utf-16-le', 'strict')
    except UnicodeError as exc:
        raise ValueError(name + ' has invalid Unicode') from exc
    return value

def _local_path(value, name, directory=False):
    value = _string(value,name)
    drive, tail = ntpath.splitdrive(value)
    if len(drive) != 2 or drive[1] != ':' or not drive[0].isalpha() or not tail.startswith(('\\','/')):
        raise ValueError(name + ' must be an absolute local drive path')
    if any(ord(ch)<32 for ch in value) or ':' in tail:
        raise ValueError(name + ' has unsafe path characters')
    if directory:
        if not os.path.isdir(value):
            raise ValueError(name + ' is not a directory')
    elif not value.lower().endswith('.exe') or not os.path.isfile(value):
        raise ValueError(name + ' must be an existing .exe file')
    return value

def _launch_inputs(argv,env,cwd,stdio):
    if type(argv) is not list or not argv:
        raise ValueError('argv must be a nonempty list')
    args = [_string(arg,'argument') for arg in argv]
    exe = _local_path(args[0],'executable')
    command = subprocess.list2cmdline(args)
    if len(command.encode('utf-16-le'))//2 >= 32767:
        raise ValueError('command line exceeds Windows limit')
    cwd = _local_path(cwd,'cwd',True)
    if type(env) is not dict:
        raise ValueError('env must be an explicit dict')
    entries, keys = [], set()
    for key,value in env.items():
        key, value = _string(key,'env key'), _string(value,'env value')
        if not key or '=' in key or any(ord(ch)<32 for ch in key) or key.casefold() in keys:
            raise ValueError('invalid or case-insensitively duplicate env key')
        keys.add(key.casefold())
        entries.append((key,value))
    env_block = '\0'.join(key+'='+value for key,value in sorted(entries,key=lambda pair:pair[0].upper())) + '\0\0'
    if len(env_block.encode('utf-16-le'))//2 > 32767:
        raise ValueError('environment exceeds configured bounded Windows block')
    handles = []
    for stream in stdio:
        fd = stream if type(stream) is int else stream.fileno()
        if type(fd) is not int or fd < 0:
            raise ValueError('stdio must be open file descriptors/files')
        handle = msvcrt.get_osfhandle(fd)
        if GetFileType(handle) not in (1,2,3):
            raise ValueError('stdio handle must be a file, character device or pipe')
        handles.append(handle)
    return exe,command,env_block,cwd,handles

class OwnedProcess:
    """Original process handle remains owned until close/job close; PID is informational."""
    def __init__(self,handle,pid,lock):
        self._handle, self.pid, self._lock = handle,pid,lock

    def poll(self):
        with self._lock:
            if not self._handle:
                raise RuntimeError('process handle closed')
            status = WaitForSingleObject(self._handle,0)
            if status == WAIT_TIMEOUT:
                return None
            if status != WAIT_OBJECT_0:
                raise C.WinError(C.get_last_error(),'WaitForSingleObject')
            result = W.DWORD()
            _check(GetExitCodeProcess(self._handle,C.byref(result)),'GetExitCodeProcess')
            return result.value

    def wait(self,timeout=30):
        timeout = _timeout(timeout)
        with self._lock:
            if not self._handle:
                raise RuntimeError('process handle closed')
            status = WaitForSingleObject(self._handle,math.ceil(timeout*1000))
            if status == WAIT_TIMEOUT:
                raise TimeoutError('root process wait expired; job state is separate')
            if status != WAIT_OBJECT_0:
                raise C.WinError(C.get_last_error(),'WaitForSingleObject')
            return self.poll()

    def close(self):
        with self._lock:
            if self._handle:
                _check(CloseHandle(self._handle),'CloseHandle process')
                self._handle = None

class OwnedJob:
    def __init__(self,max_memory_bytes,max_processes):
        _positive(max_memory_bytes,(1 << (C.sizeof(SIZE_T)*8))-1,'max_memory_bytes')
        _positive(max_processes,0xffffffff,'max_processes')
        self._lock, self._processes, self._sealed = threading.RLock(),[],False
        self._handle = CreateJobObject(None,None)  # unnamed, default non-inheritable
        _check(self._handle,'CreateJobObjectW')
        limits = EXTENDED_LIMIT()
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_JOB_MEMORY | JOB_OBJECT_LIMIT_ACTIVE_PROCESS
        limits.BasicLimitInformation.ActiveProcessLimit = max_processes
        limits.JobMemoryLimit = max_memory_bytes
        try:
            _check(SetInformationJobObject(self._handle,9,C.byref(limits),C.sizeof(limits)),'SetInformationJobObject')
        except BaseException:
            CloseHandle(self._handle)
            self._handle = None
            raise

    def _open(self):
        if not self._handle:
            raise RuntimeError('job handle closed; local termination evidence unknown')

    def create_process(self,argv,env,cwd,stdin,stdout,stderr):
        # Validate all caller data before any handle allocation or process effect.
        exe,command,env_block,cwd,stdio = _launch_inputs(argv,env,cwd,(stdin,stdout,stderr))
        with self._lock:
            self._open()
            if self._sealed:
                raise RuntimeError('job termination requested; further launch prohibited')
            duplicates, attrs_ready = [],False
            try:
                current = GetCurrentProcess()
                for handle in stdio:
                    duplicate = W.HANDLE()
                    _check(DuplicateHandle(current,handle,current,C.byref(duplicate),0,True,2),'DuplicateHandle stdio')
                    duplicates.append(duplicate.value)
                size = SIZE_T()
                InitializeAttributes(None,2,0,C.byref(size))
                if not size.value:
                    raise C.WinError(C.get_last_error(),'InitializeProcThreadAttributeList size')
                attributes = C.create_string_buffer(size.value)
                _check(InitializeAttributes(attributes,2,0,C.byref(size)),'InitializeProcThreadAttributeList')
                attrs_ready = True
                jobs = (W.HANDLE*1)(self._handle)
                inherited = (W.HANDLE*len(duplicates))(*duplicates)
                _check(UpdateAttribute(attributes,0,PROC_THREAD_ATTRIBUTE_JOB_LIST,jobs,C.sizeof(jobs),None,None),'Update JOB_LIST')
                _check(UpdateAttribute(attributes,0,PROC_THREAD_ATTRIBUTE_HANDLE_LIST,inherited,C.sizeof(inherited),None,None),'Update HANDLE_LIST')
                startup = STARTUPINFOEX()
                startup.StartupInfo.cb = C.sizeof(startup)
                startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES
                startup.StartupInfo.hStdInput,startup.StartupInfo.hStdOutput,startup.StartupInfo.hStdError = duplicates
                startup.lpAttributeList = C.cast(attributes,C.c_void_p)
                info = PROCESS_INFORMATION()
                _check(CreateProcess(exe,C.create_unicode_buffer(command),None,None,True,
                       EXTENDED_STARTUPINFO_PRESENT|CREATE_NO_WINDOW|CREATE_UNICODE_ENVIRONMENT,
                       C.create_unicode_buffer(env_block),cwd,C.byref(startup),C.byref(info)),'CreateProcessW with JOB_LIST')
                CloseHandle(info.hThread)
                process = OwnedProcess(info.hProcess,info.dwProcessId,self._lock)
                self._processes.append(process)
                return process
            finally:
                if attrs_ready:
                    DeleteAttributes(attributes)
                for handle in duplicates:
                    CloseHandle(handle)

    def snapshot(self):
        with self._lock:
            self._open()
            accounting, limits = BASIC_ACCOUNTING(),EXTENDED_LIMIT()
            _check(QueryInformationJobObject(self._handle,1,C.byref(accounting),C.sizeof(accounting),None),'Query job accounting; termination unknown')
            _check(QueryInformationJobObject(self._handle,9,C.byref(limits),C.sizeof(limits),None),'Query job memory; termination unknown')
            roots_signaled = all(process.poll() is not None for process in self._processes if process._handle)
            return {'active_processes':accounting.ActiveProcesses,'total_processes':accounting.TotalProcesses,
                    'peak_job_memory_bytes':limits.PeakJobMemoryUsed,'peak_process_memory_bytes':limits.PeakProcessMemoryUsed,
                    'roots_signaled':roots_signaled,
                    'state':'tree-stopped' if accounting.ActiveProcesses == 0 and roots_signaled else 'running'}

    def terminate_and_wait(self,timeout):
        timeout = _timeout(timeout)
        with self._lock:
            self._open()
            self._sealed = True
            _check(TerminateJobObject(self._handle,1),'TerminateJobObject; termination unknown')
            deadline = time.monotonic()+timeout
            while True:
                observation = self.snapshot()
                # Windows accounting removal and process HANDLE signalling can
                # occur separately. Retained roots must also be signalled before
                # returning a termination receipt (never substitute PID checks).
                if observation['state'] == 'tree-stopped':
                    return observation
                remaining = deadline-time.monotonic()
                if remaining <= 0:
                    raise TimeoutError('job termination deadline; termination unknown')
                time.sleep(min(.01,remaining))

    def close(self):
        with self._lock:
            self._sealed = True
            if self._handle:
                _check(CloseHandle(self._handle),'CloseHandle job')
                self._handle = None
            for process in self._processes:
                process.close()
            self._processes.clear()

    def __enter__(self):
        self._open()
        return self

    def __exit__(self,*_):
        self.close()
