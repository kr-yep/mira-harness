// Read-only ABI/API inspection. No profile, ACL, child process or isolation
// claims are created here. Actual AppContainer experiments need owner approval.
using System;
using System.Runtime.InteropServices;

[assembly: DefaultDllImportSearchPaths(DllImportSearchPath.System32)]

internal static class WindowsBoundaryProbe
{
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr LoadLibraryEx(string path, IntPtr file, uint flags);
    [DllImport("kernel32.dll", CharSet = CharSet.Ansi, ExactSpelling = true)]
    private static extern IntPtr GetProcAddress(IntPtr module, string name);
    [DllImport("kernel32.dll")]
    private static extern bool FreeLibrary(IntPtr module);
    [DllImport("kernel32.dll")]
    private static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);
    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool GetTokenInformation(IntPtr token, uint kind, out uint value, uint size, out uint returned);

    [StructLayout(LayoutKind.Sequential)]
    private struct StartupInfo
    {
        public uint cb;
        public IntPtr reserved, desktop, title;
        public uint x, y, xSize, ySize, xChars, yChars, fill, flags;
        public ushort show, reservedBytes;
        public IntPtr reservedPointer, stdin, stdout, stderr;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct StartupInfoEx { public StartupInfo startup; public IntPtr attributes; }
    [StructLayout(LayoutKind.Sequential)]
    private struct SecurityCapabilities { public IntPtr sid, capabilities; public uint count, reserved; }
    [StructLayout(LayoutKind.Sequential)]
    private struct BasicLimit
    {
        public long processTime, jobTime;
        public uint flags;
        public UIntPtr minWorkingSet, maxWorkingSet;
        public uint activeProcesses;
        public UIntPtr affinity;
        public uint priority, scheduling;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct IoCounters { public ulong read, write, other, readBytes, writeBytes, otherBytes; }
    [StructLayout(LayoutKind.Sequential)]
    private struct ExtendedLimit
    {
        public BasicLimit basic;
        public IoCounters io;
        public UIntPtr processMemory, jobMemory, peakProcessMemory, peakJobMemory;
    }
    private static bool Has(string dll, params string[] symbols)
    {
        IntPtr module = LoadLibraryEx(dll, IntPtr.Zero, 0x800); // LOAD_LIBRARY_SEARCH_SYSTEM32
        if (module == IntPtr.Zero) return false;
        try { foreach (string symbol in symbols) if (GetProcAddress(module, symbol) == IntPtr.Zero) return false; return true; }
        finally { FreeLibrary(module); }
    }
    private static string Json(bool value) { return value ? "true" : "false"; }
    private static int Main(string[] args)
    {
        if (args.Length != 1 || args[0] != "inspect")
        {
            Console.WriteLine("{\"kind\":\"denied\",\"reason\":\"read-only-inspection-only\"}"); return 2;
        }
        try
        {
            bool abi = Environment.Is64BitProcess && Marshal.SizeOf(typeof(StartupInfoEx)) == 112
                && Marshal.SizeOf(typeof(SecurityCapabilities)) == 24 && Marshal.SizeOf(typeof(ExtendedLimit)) == 144;
            bool api = Has("userenv.dll", "CreateAppContainerProfile", "DeleteAppContainerProfile", "DeriveAppContainerSidFromAppContainerName")
                && Has("kernel32.dll", "InitializeProcThreadAttributeList", "UpdateProcThreadAttribute", "DeleteProcThreadAttributeList",
                    "CreateProcessW", "CreateJobObjectW", "SetInformationJobObject", "IsProcessInJob", "GetProcessMitigationPolicy");
            IntPtr token = IntPtr.Zero; uint value = 0, length = 0; bool lpacQuery = false; int queryError = 0;
            try
            {
                if (OpenProcessToken(GetCurrentProcess(), 0x8, out token)) lpacQuery = GetTokenInformation(token, 46, out value, 4, out length);
                if (!lpacQuery) queryError = Marshal.GetLastWin32Error();
            }
            finally { if (token != IntPtr.Zero) CloseHandle(token); }
            Console.WriteLine("{\"kind\":\"read-only-windows-boundary-inspection\",\"x64AbiMatches\":" + Json(abi)
                + ",\"requiredApiExportsAvailable\":" + Json(api) + ",\"lpacTokenQueryAvailable\":" + Json(lpacQuery)
                + ",\"lpacQueryErrorCode\":" + queryError + ",\"lpacQueryReturnLength\":" + length
                + ",\"profileCreated\":false,\"aclChanged\":false,\"sandboxedChildStarted\":false,\"isolationVerified\":false}");
            return abi && api ? 0 : 1;
        }
        catch { Console.WriteLine("{\"kind\":\"denied\",\"reason\":\"windows-inspection-failed\"}"); return 1; }
    }
}
