$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class MiraPowerRequest {
    [StructLayout(LayoutKind.Sequential)] struct Reason {
        public uint Version, Flags;
        public IntPtr SimpleReason;
        public uint UnusedId, UnusedCount;
        public IntPtr UnusedStrings;
    }
    [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr PowerCreateRequest(ref Reason reason);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool PowerSetRequest(IntPtr handle, int type);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool PowerClearRequest(IntPtr handle, int type);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool CloseHandle(IntPtr handle);
    public static void Run() {
        IntPtr text=Marshal.StringToHGlobalUni("Mira: owner-selected keep-awake mode");
        IntPtr handle=IntPtr.Zero;
        bool active=false;
        try {
            var reason=new Reason {Version=0,Flags=1,SimpleReason=text};
            handle=PowerCreateRequest(ref reason);
            if(handle==new IntPtr(-1)) throw new Win32Exception(Marshal.GetLastWin32Error());
            Console.WriteLine("ready");
            string command;
            while((command=Console.ReadLine())!=null) {
                if(command!="on" && command!="off") throw new InvalidOperationException("invalid-power-command");
                bool next=command=="on";
                if(next!=active) {
                    // SystemRequired only: do not keep the display on or override deliberate sleep.
                    if(!(next?PowerSetRequest(handle,1):PowerClearRequest(handle,1)))
                        throw new Win32Exception(Marshal.GetLastWin32Error());
                    active=next;
                }
                Console.WriteLine(command);
            }
        } finally {
            if(handle!=IntPtr.Zero && handle!=new IntPtr(-1)) {
                if(active) PowerClearRequest(handle,1);
                CloseHandle(handle);
            }
            Marshal.FreeHGlobal(text);
        }
    }
}
'@
[MiraPowerRequest]::Run()
