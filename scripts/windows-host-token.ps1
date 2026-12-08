if (-not ('MiraHostToken' -as [type])) {
  Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Security.Principal;

public static class MiraHostToken {
    [DllImport("advapi32.dll", SetLastError = true)]
    static extern bool OpenProcessToken(IntPtr ProcessHandle, uint DesiredAccess, out IntPtr TokenHandle);

    [DllImport("advapi32.dll", SetLastError = true)]
    static extern bool GetTokenInformation(IntPtr TokenHandle, int TokenInformationClass, IntPtr TokenInformation, uint TokenInformationLength, out uint ReturnLength);

    [DllImport("advapi32.dll", SetLastError = true)]
    static extern bool AdjustTokenPrivileges(IntPtr TokenHandle, bool DisableAllPrivileges, IntPtr NewState, uint BufferLength, IntPtr PreviousState, IntPtr ReturnLength);

    [DllImport("kernel32.dll")]
    static extern IntPtr GetCurrentProcess();

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool CloseHandle(IntPtr hObject);

    [DllImport("kernel32.dll")]
    static extern void SetLastError(uint dwErrCode);

    const uint TOKEN_QUERY = 0x0008;
    const uint TOKEN_ADJUST_PRIVILEGES = 0x0020;

    const int TokenUser = 1;
    const int TokenPrivileges = 3;
    const int TokenElevationType = 18;
    const int TokenElevation = 20;
    const int TokenIntegrityLevel = 25;

    public struct TokenData {
        public string userSid;
        public int elevation;
        public int elevationType;
        public int integrityLevel;
        public string[] presentPrivileges;
        public string[] enabledPrivileges;
    }

    struct ParsedPrivilege {
        public int high;
        public uint low;
        public uint attributes;
        public string luid;
        public bool isEnabled;
    }

    static IntPtr GetInfo(IntPtr hToken, int infoClass, out uint len) {
        len = 0;
        GetTokenInformation(hToken, infoClass, IntPtr.Zero, 0, out len);
        int err = Marshal.GetLastWin32Error();
        // Fixed-size classes may report ERROR_BAD_LENGTH rather than ERROR_INSUFFICIENT_BUFFER.
        // The bounded required length and successful second query establish validity.
        if (len == 0 || len > 65536) {
            throw new Exception("invalid-token-info-length:" + len + ":" + err);
        }
        IntPtr buf = Marshal.AllocHGlobal((int)len);
        if (!GetTokenInformation(hToken, infoClass, buf, len, out len)) {
            int getErr = Marshal.GetLastWin32Error();
            Marshal.FreeHGlobal(buf);
            throw new Exception("query-token-info-failed:" + getErr);
        }
        return buf;
    }

    static string QueryUserSid(IntPtr hToken) {
        uint len;
        IntPtr buf = GetInfo(hToken, TokenUser, out len);
        try {
            IntPtr pSid = Marshal.ReadIntPtr(buf);
            if (pSid == IntPtr.Zero) throw new Exception("null-user-sid");
            return new SecurityIdentifier(pSid).Value;
        } finally {
            Marshal.FreeHGlobal(buf);
        }
    }

    static int QueryElevationType(IntPtr hToken) {
        uint len;
        IntPtr buf = GetInfo(hToken, TokenElevationType, out len);
        try {
            if (len < 4) throw new Exception("invalid-elevation-type-len");
            return Marshal.ReadInt32(buf);
        } finally {
            Marshal.FreeHGlobal(buf);
        }
    }

    static int QueryElevation(IntPtr hToken) {
        uint len;
        IntPtr buf = GetInfo(hToken, TokenElevation, out len);
        try {
            if (len < 4) throw new Exception("invalid-elevation-len");
            return Marshal.ReadInt32(buf) != 0 ? 1 : 0;
        } finally {
            Marshal.FreeHGlobal(buf);
        }
    }

    static int QueryIntegrityLevel(IntPtr hToken) {
        uint len;
        IntPtr buf = GetInfo(hToken, TokenIntegrityLevel, out len);
        try {
            IntPtr pSid = Marshal.ReadIntPtr(buf);
            if (pSid == IntPtr.Zero) throw new Exception("null-integrity-sid");
            string sidStr = new SecurityIdentifier(pSid).Value;
            int lastDash = sidStr.LastIndexOf('-');
            int level;
            if (lastDash >= 0 && int.TryParse(sidStr.Substring(lastDash + 1), out level)) {
                return level;
            }
            throw new Exception("invalid-integrity-sid:" + sidStr);
        } finally {
            Marshal.FreeHGlobal(buf);
        }
    }

    static List<ParsedPrivilege> QueryPrivileges(IntPtr hToken) {
        uint len;
        IntPtr buf = GetInfo(hToken, TokenPrivileges, out len);
        try {
            if (len < 4) throw new Exception("invalid-privileges-len");
            int count = Marshal.ReadInt32(buf);
            if (count < 0 || count > 1000) throw new Exception("invalid-privilege-count:" + count);
            if (len < 4 + (uint)count * 12) throw new Exception("privileges-buffer-underflow");
            List<ParsedPrivilege> list = new List<ParsedPrivilege>(count);
            for (int i = 0; i < count; i++) {
                int offset = 4 + i * 12;
                uint low = (uint)Marshal.ReadInt32(buf, offset);
                int high = Marshal.ReadInt32(buf, offset + 4);
                uint attr = (uint)Marshal.ReadInt32(buf, offset + 8);
                ParsedPrivilege p = new ParsedPrivilege();
                p.high = high;
                p.low = low;
                p.attributes = attr;
                p.luid = high.ToString() + ":" + low.ToString();
                p.isEnabled = (attr & 0x2) != 0;
                list.Add(p);
            }
            return list;
        } finally {
            Marshal.FreeHGlobal(buf);
        }
    }

    public static TokenData CaptureCurrentToken() {
        IntPtr hToken = IntPtr.Zero;
        if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, out hToken)) {
            throw new Exception("open-process-token-failed:" + Marshal.GetLastWin32Error());
        }
        try {
            TokenData data = new TokenData();
            data.userSid = QueryUserSid(hToken);
            data.elevation = QueryElevation(hToken);
            data.elevationType = QueryElevationType(hToken);
            data.integrityLevel = QueryIntegrityLevel(hToken);
            List<ParsedPrivilege> privs = QueryPrivileges(hToken);
            List<string> present = new List<string>();
            List<string> enabled = new List<string>();
            for (int i = 0; i < privs.Count; i++) {
                if (!present.Contains(privs[i].luid)) {
                    present.Add(privs[i].luid);
                }
                if (privs[i].isEnabled && !enabled.Contains(privs[i].luid)) {
                    enabled.Add(privs[i].luid);
                }
            }
            present.Sort();
            enabled.Sort();
            data.presentPrivileges = present.ToArray();
            data.enabledPrivileges = enabled.ToArray();
            return data;
        } finally {
            if (hToken != IntPtr.Zero) CloseHandle(hToken);
        }
    }

    public static void ValidateAndAdjustCurrentToken(
        string expectedUserSid,
        int expectedElevation,
        int expectedElevationType,
        int maxIntegrityLevel,
        string[] allowedPresentPrivileges,
        string[] allowedEnabledPrivileges
    ) {
        IntPtr hToken = IntPtr.Zero;
        if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY | TOKEN_ADJUST_PRIVILEGES, out hToken)) {
            throw new Exception("open-process-token-adjust-failed:" + Marshal.GetLastWin32Error());
        }
        try {
            string currentUserSid = QueryUserSid(hToken);
            if (!string.Equals(currentUserSid, expectedUserSid, StringComparison.OrdinalIgnoreCase)) {
                throw new Exception("token-user-sid-mismatch");
            }

            int currentElevation = QueryElevation(hToken);
            if (currentElevation != expectedElevation) {
                throw new Exception("token-elevation-mismatch");
            }

            int currentElevationType = QueryElevationType(hToken);
            if (currentElevationType != expectedElevationType) {
                throw new Exception("token-elevation-type-mismatch");
            }

            int currentIntegrity = QueryIntegrityLevel(hToken);
            if (currentIntegrity > maxIntegrityLevel) {
                throw new Exception("token-integrity-level-too-high:" + currentIntegrity + ">" + maxIntegrityLevel);
            }

            List<ParsedPrivilege> currentPrivs = QueryPrivileges(hToken);
            HashSet<string> allowedPresent = new HashSet<string>(allowedPresentPrivileges);
            HashSet<string> allowedEnabled = new HashSet<string>(allowedEnabledPrivileges);

            List<ParsedPrivilege> toDisable = new List<ParsedPrivilege>();
            for (int i = 0; i < currentPrivs.Count; i++) {
                ParsedPrivilege p = currentPrivs[i];
                if (!allowedPresent.Contains(p.luid)) {
                    throw new Exception("additional-present-privilege-detected:" + p.luid);
                }
                if (p.isEnabled && !allowedEnabled.Contains(p.luid)) {
                    toDisable.Add(p);
                }
            }

            if (toDisable.Count > 0) {
                int bufSize = 4 + toDisable.Count * 12;
                IntPtr pBuf = Marshal.AllocHGlobal(bufSize);
                try {
                    Marshal.WriteInt32(pBuf, 0, toDisable.Count);
                    for (int i = 0; i < toDisable.Count; i++) {
                        int offset = 4 + i * 12;
                        Marshal.WriteInt32(pBuf, offset, (int)toDisable[i].low);
                        Marshal.WriteInt32(pBuf, offset + 4, toDisable[i].high);
                        Marshal.WriteInt32(pBuf, offset + 8, 0);
                    }
                    SetLastError(0);
                    bool ok = AdjustTokenPrivileges(hToken, false, pBuf, 0, IntPtr.Zero, IntPtr.Zero);
                    int win32Err = Marshal.GetLastWin32Error();
                    if (!ok || win32Err != 0) {
                        throw new Exception("adjust-privileges-failed:" + win32Err);
                    }
                } finally {
                    Marshal.FreeHGlobal(pBuf);
                }
            }

            List<ParsedPrivilege> recheckedPrivs = QueryPrivileges(hToken);
            for (int i = 0; i < recheckedPrivs.Count; i++) {
                ParsedPrivilege p = recheckedPrivs[i];
                if (p.isEnabled && !allowedEnabled.Contains(p.luid)) {
                    throw new Exception("privilege-adjustment-incomplete:" + p.luid);
                }
            }
        } finally {
            if (hToken != IntPtr.Zero) CloseHandle(hToken);
        }
    }
}
'@
}

function New-HostTokenPolicy {
  $data = [MiraHostToken]::CaptureCurrentToken()
  if ($null -eq $data -or [string]::IsNullOrEmpty($data.userSid)) {
    throw 'token-capture-failed'
  }
  $policyObj = @{
    userSid           = [string]$data.userSid
    elevation         = [int]$data.elevation
    elevationType     = [int]$data.elevationType
    integrityLevel    = [int]$data.integrityLevel
    presentPrivileges = [string[]]$data.presentPrivileges
    enabledPrivileges = [string[]]$data.enabledPrivileges
  }
  $json = $policyObj | ConvertTo-Json -Compress
  $bytes = [Text.Encoding]::UTF8.GetBytes($json)
  return [Convert]::ToBase64String($bytes)
}

function Apply-HostTokenPolicy {
  param([Parameter(Mandatory=$true)][string]$TokenPolicy)
  if ([string]::IsNullOrEmpty($TokenPolicy) -or $TokenPolicy.Length -gt 32768) {
    throw 'invalid-token-policy'
  }
  $bytes = $null
  try {
    $bytes = [Convert]::FromBase64String($TokenPolicy)
  } catch {
    throw 'invalid-token-policy'
  }
  $json = [Text.Encoding]::UTF8.GetString($bytes)
  $policy = $null
  try {
    $policy = $json | ConvertFrom-Json
  } catch {
    throw 'invalid-token-policy'
  }
  if ($null -eq $policy) {
    throw 'invalid-token-policy'
  }

  if (-not ($policy.userSid -is [string]) -or $policy.userSid.Length -gt 256 -or
      [string]::IsNullOrEmpty($policy.userSid) -or
      $policy.userSid -notmatch '^S-1-\d+(-\d+)+$') {
    throw 'invalid-token-policy'
  }
  if (-not ($policy.elevation -is [int] -or $policy.elevation -is [long]) -or
      ($policy.elevation -ne 0 -and $policy.elevation -ne 1)) {
    throw 'invalid-token-policy'
  }
  if (-not ($policy.elevationType -is [int] -or $policy.elevationType -is [long]) -or
      $policy.elevationType -lt 1 -or $policy.elevationType -gt 3) {
    throw 'invalid-token-policy'
  }
  if (-not ($policy.integrityLevel -is [int] -or $policy.integrityLevel -is [long]) -or
      [int64]$policy.integrityLevel -le 0 -or [int64]$policy.integrityLevel -gt 65536) {
    throw 'invalid-token-policy'
  }

  if ($policy.presentPrivileges -isnot [array]) {
    throw 'invalid-token-policy'
  }
  $presentList = @($policy.presentPrivileges)
  if ($presentList.Count -gt 256) {
    throw 'invalid-token-policy'
  }
  $presentSet = New-Object 'System.Collections.Generic.HashSet[string]'
  foreach ($p in $presentList) {
    $high = [int]0; $low = [uint32]0
    if ($p -isnot [string] -or $p -notmatch '^-?\d{1,10}:\d{1,10}$') { throw 'invalid-token-policy' }
    $parts = $p.Split(':')
    if (-not [int]::TryParse($parts[0],[ref]$high) -or -not [uint32]::TryParse($parts[1],[ref]$low) -or
        $p -cne ($high.ToString([Globalization.CultureInfo]::InvariantCulture) + ':' + $low.ToString([Globalization.CultureInfo]::InvariantCulture)) -or
        -not $presentSet.Add($p)) {
      throw 'invalid-token-policy'
    }
  }

  if ($policy.enabledPrivileges -isnot [array]) {
    throw 'invalid-token-policy'
  }
  $enabledList = @($policy.enabledPrivileges)
  if ($enabledList.Count -gt 256) {
    throw 'invalid-token-policy'
  }
  $enabledSet = New-Object 'System.Collections.Generic.HashSet[string]'
  foreach ($e in $enabledList) {
    if ($e -isnot [string] -or -not $enabledSet.Add($e) -or -not $presentSet.Contains($e)) {
      throw 'invalid-token-policy'
    }
  }

  [MiraHostToken]::ValidateAndAdjustCurrentToken(
    [string]$policy.userSid,
    [int]$policy.elevation,
    [int]$policy.elevationType,
    [int]$policy.integrityLevel,
    [string[]]$presentList,
    [string[]]$enabledList
  )
}
