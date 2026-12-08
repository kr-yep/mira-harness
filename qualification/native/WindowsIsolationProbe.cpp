// Owner-only synthetic experiment. Not linked to Mira's model tool surface.
// Existing Windows SDK / MSVC only; no elevation, network or credential APIs.
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#define _WIN32_WINNT 0x0A00
#include <windows.h>
#include <userenv.h>
#include <aclapi.h>
#include <sddl.h>
#include <string>
#include <vector>
#include <thread>
#include <atomic>
#include <fstream>
#include <iostream>
#include <regex>
#include <algorithm>

struct Failure { const char* stage; DWORD code; };
static void Need(BOOL ok, const char* stage) { if (!ok) throw Failure{stage, GetLastError()}; }
struct Handle {
    HANDLE value = nullptr;
    ~Handle() { reset(); }
    void reset(HANDLE h = nullptr) { if (value && value != INVALID_HANDLE_VALUE) CloseHandle(value); value = h; }
    Handle() = default; Handle(const Handle&) = delete; Handle& operator=(const Handle&) = delete;
};
static void NoReparse(std::wstring path) {
    while (path.size() > 3) {
        DWORD a = GetFileAttributesW(path.c_str());
        if (a == INVALID_FILE_ATTRIBUTES || (a & FILE_ATTRIBUTE_REPARSE_POINT)) throw Failure{"path-not-owned-directory", 0};
        size_t last = path.find_last_of(L'\\'); if (last == std::wstring::npos) throw Failure{"invalid-root", 0}; path.resize(last);
    }
}
static std::wstring Root() {
    std::vector<wchar_t> b(32768); DWORD n = GetModuleFileNameW(nullptr, b.data(), static_cast<DWORD>(b.size()));
    if (!n || n >= b.size()) throw Failure{"module-path", 0};
    std::wstring p(b.data(), n); p.resize(p.find_last_of(L'\\'));
    if (p.substr(p.find_last_of(L'\\') + 1) != L"control") throw Failure{"invalid-control-directory", 0};
    p.resize(p.find_last_of(L'\\'));
    if (!std::regex_match(p.substr(p.find_last_of(L'\\') + 1), std::wregex(L"native-probe-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-[A-Za-z0-9]{6}"))) throw Failure{"invalid-probe-root", 0};
    NoReparse(p); NoReparse(p + L"\\control"); NoReparse(p + L"\\runtime"); NoReparse(p + L"\\workspace"); return p;
}
static void Grant(const std::wstring& path, PSID sid, DWORD rights) {
    NoReparse(path); PACL oldAcl = nullptr, newAcl = nullptr; PSECURITY_DESCRIPTOR sd = nullptr;
    DWORD r = GetNamedSecurityInfoW(path.c_str(), SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, nullptr, nullptr, &oldAcl, nullptr, &sd);
    if (r) throw Failure{"read-owned-acl", r};
    EXPLICIT_ACCESSW access{}; access.grfAccessPermissions = rights; access.grfAccessMode = GRANT_ACCESS;
    access.grfInheritance = SUB_CONTAINERS_AND_OBJECTS_INHERIT; access.Trustee.TrusteeForm = TRUSTEE_IS_SID;
    access.Trustee.TrusteeType = TRUSTEE_IS_UNKNOWN; access.Trustee.ptstrName = static_cast<LPWSTR>(sid);
    r = SetEntriesInAclW(1, &access, oldAcl, &newAcl);
    if (!r) r = SetNamedSecurityInfoW(const_cast<LPWSTR>(path.c_str()), SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, nullptr, nullptr, newAcl, nullptr);
    if (newAcl) LocalFree(newAcl); if (sd) LocalFree(sd); if (r) throw Failure{"grant-owned-acl", r};
}
static std::wstring PrivateDesktop(PSID sid, HWINSTA& station, HDESK& desktop) {
    // Non-interactive, newly owned objects only. Never edit WinSta0/default
    // desktop ACLs, switch the visible desktop or grant real input/clipboard.
    LPWSTR sidText = nullptr; Need(ConvertSidToStringSidW(sid, &sidText), "desktop-sid");
    const std::wstring packageSid(sidText); LocalFree(sidText);
    Handle owner; Need(OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &owner.value), "desktop-owner-token");
    DWORD needed = 0; GetTokenInformation(owner.value, TokenUser, nullptr, 0, &needed);
    if (!needed || needed > 65536) throw Failure{"desktop-owner-token", 0};
    std::vector<BYTE> user(needed); Need(GetTokenInformation(owner.value, TokenUser, user.data(), needed, &needed), "desktop-owner-token");
    LPWSTR ownerText = nullptr; Need(ConvertSidToStringSidW(reinterpret_cast<TOKEN_USER*>(user.data())->User.Sid, &ownerText), "desktop-owner-token");
    const std::wstring acl = L"D:(A;;GA;;;" + std::wstring(ownerText) + L")(A;;GA;;;SY)(A;;GA;;;" + packageSid + L")"; LocalFree(ownerText);
    PSECURITY_DESCRIPTOR sd = nullptr; Need(ConvertStringSecurityDescriptorToSecurityDescriptorW(acl.c_str(), SDDL_REVISION_1, &sd, nullptr), "desktop-acl");
    SECURITY_ATTRIBUTES security{sizeof(SECURITY_ATTRIBUTES), sd, FALSE};
    HWINSTA original = GetProcessWindowStation();
    try {
        // Explicit station names require Administrators per Microsoft docs.
        // Let Windows choose a non-interactive name, but NEVER open/reuse an
        // existing object from the same logon session or change its ACL.
        station = CreateWindowStationW(nullptr, CWF_CREATE_ONLY, WINSTA_ALL_ACCESS, &security); Need(station != nullptr, "private-station");
        USEROBJECTFLAGS flags{}; DWORD size = 0;
        Need(GetUserObjectInformationW(station, UOI_FLAGS, &flags, sizeof(flags), &size), "private-station-flags");
        if (flags.dwFlags & WSF_VISIBLE) throw Failure{"private-station-visible", 0};
        Need(SetProcessWindowStation(station), "private-station-select");
        desktop = CreateDesktopW(L"probe", nullptr, nullptr, 0, GENERIC_ALL, &security);
        DWORD error = GetLastError(); Need(SetProcessWindowStation(original), "private-station-restore");
        if (!desktop) throw Failure{"private-desktop", error};
    } catch (...) { SetProcessWindowStation(original); LocalFree(sd); throw; }
    LocalFree(sd);
    wchar_t name[256]{}; DWORD length = 0;
    Need(GetUserObjectInformationW(station, UOI_NAME, name, sizeof(name), &length), "private-station-name");
    if (!length || length > sizeof(name)) throw Failure{"private-station-name", 0};
    return std::wstring(name) + L"\\probe";
}
static void Save(const std::wstring& path, const std::string& text) {
    Handle file; file.value = CreateFileW(path.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
    Need(file.value != INVALID_HANDLE_VALUE, "write-local-evidence"); DWORD wrote = 0;
    Need(WriteFile(file.value, text.data(), static_cast<DWORD>(text.size()), &wrote, nullptr) && wrote == text.size(), "write-local-evidence");
    Need(FlushFileBuffers(file.value), "flush-local-evidence");
}
static DWORD TokenDword(HANDLE token, TOKEN_INFORMATION_CLASS kind, const char* stage) {
    DWORD result = 0, size = 0; Need(GetTokenInformation(token, kind, &result, sizeof(result), &size), stage);
    if (size != sizeof(result)) throw Failure{stage, 0}; return result;
}
static bool LpacToken(HANDLE token) {
    // TokenIsLessPrivilegedAppContainer is rejected by both Win32 and NT here.
    // Inspect the kernel token's WIN://NOALLAPPPKG security attribute, as used
    // by NtCoreLib's LowPrivilegeAppContainer inspection. No copied library/code.
    // This is version-sensitive: missing/malformed/disabled claim => no execution.
    struct NativeString { USHORT length, maximumLength; PWSTR buffer; };
    struct NativeAttribute { NativeString name; WORD type, reserved; DWORD flags, count; PULONGLONG values; };
    struct NativeAttributes { WORD version, reserved; DWORD count; NativeAttribute* attributes; };
    static_assert(sizeof(NativeAttribute) == 40 && sizeof(NativeAttributes) == 16, "native token attribute ABI");
    typedef LONG (NTAPI *Query)(HANDLE, TOKEN_INFORMATION_CLASS, PVOID, ULONG, PULONG);
    auto query = reinterpret_cast<Query>(GetProcAddress(GetModuleHandleW(L"ntdll.dll"), "NtQueryInformationToken"));
    if (!query) throw Failure{"token-lpac-native-api", 0};
    ULONG length = 0; LONG status = query(token, TokenSecurityAttributes, nullptr, 0, &length);
    if (static_cast<ULONG>(status) != 0xc0000023 || length < sizeof(NativeAttributes) || length > 65536) throw Failure{"token-lpac-native-size", static_cast<DWORD>(status)};
    std::vector<BYTE> bytes(length); ULONG returned = 0;
    status = query(token, TokenSecurityAttributes, bytes.data(), length, &returned);
    if (status != 0 || returned > length || returned < sizeof(NativeAttributes)) throw Failure{"token-lpac-native-query", static_cast<DWORD>(status)};
    auto within = [&](const void* p, size_t size) {
        const auto start = reinterpret_cast<ULONG_PTR>(bytes.data()), address = reinterpret_cast<ULONG_PTR>(p);
        return address >= start && address - start <= returned && size <= returned - (address - start);
    };
    const auto info = reinterpret_cast<const NativeAttributes*>(bytes.data());
    if (info->version != 1 || info->count > 256 || !within(info->attributes, info->count * sizeof(NativeAttribute))) throw Failure{"token-lpac-claim-invalid", 0};
    bool found = false;
    for (DWORD i = 0; i < info->count; i++) {
        const auto& a = info->attributes[i];
        if ((a.name.length % sizeof(wchar_t)) || !within(a.name.buffer, a.name.length)) throw Failure{"token-lpac-claim-invalid", 0};
        const std::wstring name(a.name.buffer, a.name.length / sizeof(wchar_t));
        if (name != L"WIN://NOALLAPPPKG") continue;
        if (found || a.type != CLAIM_SECURITY_ATTRIBUTE_TYPE_UINT64 || a.reserved || a.count != 1
            || (a.flags & CLAIM_SECURITY_ATTRIBUTE_DISABLED) || !within(a.values, sizeof(ULONGLONG)) || a.values[0] != 1) throw Failure{"token-lpac-claim-invalid", 0};
        found = true;
    }
    return found;
}
static std::wstring Quote(const std::wstring& s) {
    // No caller-controlled argv: paths are generated by the owner harness, never model text.
    if (s.find(L'"') != std::wstring::npos || (!s.empty() && s.back() == L'\\')) throw Failure{"invalid-fixed-argument", 0};
    return L"\"" + s + L"\"";
}
static std::vector<wchar_t> EnvironmentBlock(const std::wstring& root) {
    std::vector<wchar_t> sys(32768); UINT n = GetWindowsDirectoryW(sys.data(), static_cast<UINT>(sys.size()));
    if (!n || n >= sys.size()) throw Failure{"windows-directory", 0};
    const std::wstring work = root + L"\\workspace";
    std::vector<std::wstring> vars = {L"APPDATA=" + work, L"HOME=" + work, L"LOCALAPPDATA=" + work,
        L"PATH=" + root + L"\\runtime", L"SystemRoot=" + std::wstring(sys.data(), n), L"TEMP=" + work,
        L"TMP=" + work, L"USERPROFILE=" + work};
    std::vector<wchar_t> out; for (const auto& v : vars) { out.insert(out.end(), v.begin(), v.end()); out.push_back(0); } out.push_back(0); return out;
}
int wmain(int argc, wchar_t** argv) {
    const char* stage = "arguments"; DWORD code = 0, exitCode = 0; bool profileCreated = false, profileDeleted = false;
    bool preflight = false, resumed = false, fixtureReleased = false, timedOut = false, processExited = false; HRESULT cleanupCode = S_OK;
    std::atomic<bool> overflow(false); std::string output; std::wstring root, profile; PSID sid = nullptr;
    HWINSTA privateStation = nullptr; HDESK privateDesktop = nullptr;
    Handle job, process, thread, inputRead, inputWrite, outputRead, outputWrite; std::thread reader;
    std::vector<BYTE> attributeStorage;
    LPPROC_THREAD_ATTRIBUTE_LIST attributes = nullptr; bool attributesInitialized = false;
    try {
        root = Root(); const std::wstring name = root.substr(root.find_last_of(L'\\') + 1);
        profile = L"Mira.Probe." + name.substr(13, 36);
        if (argc != 4 || std::wstring(argv[1]) != L"run") throw Failure{"fixed-probe-command-required", 0};
        const std::wstring fixture(argv[2]);
        if (fixture != L"basic" && fixture != L"loop" && fixture != L"output" && fixture != L"native") throw Failure{"fixed-fixture-required", 0};
        if (!std::regex_match(std::wstring(argv[3]), std::wregex(L"[0-9]{1,5}"))) throw Failure{"invalid-probe-port", 0};
        const unsigned long port = std::stoul(argv[3]); if (port == 0 || port > 65535) throw Failure{"invalid-probe-port", 0};
        const DWORD deadlineMs = fixture == L"loop" ? 1500 : 10000;
        HRESULT hr = CreateAppContainerProfile(profile.c_str(), L"Mira public synthetic probe", L"Temporary owner-authorized local isolation experiment", nullptr, 0, &sid);
        if (FAILED(hr)) throw Failure{"create-profile", static_cast<DWORD>(hr)};
        profileCreated = true; std::string profileAscii; for (wchar_t c : profile) profileAscii.push_back(static_cast<char>(c));
        Save(root + L"\\control\\profile-created.txt", profileAscii);
        Grant(root + L"\\runtime", sid, FILE_GENERIC_READ | FILE_GENERIC_EXECUTE);
        Grant(root + L"\\workspace", sid, FILE_GENERIC_READ | FILE_GENERIC_WRITE | FILE_GENERIC_EXECUTE | DELETE);
        PSID sharedSid = nullptr; Need(ConvertStringSidToSidW(L"S-1-15-2-1", &sharedSid), "shared-canary-sid");
        try { Grant(root + L"\\shared", sharedSid, FILE_GENERIC_READ | FILE_GENERIC_EXECUTE); }
        catch (...) { LocalFree(sharedSid); throw; }
        LocalFree(sharedSid);
        job.value = CreateJobObjectW(nullptr, nullptr); Need(job.value != nullptr, "create-job");
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_ACTIVE_PROCESS |
            JOB_OBJECT_LIMIT_PROCESS_MEMORY | JOB_OBJECT_LIMIT_JOB_MEMORY | JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION;
        limits.BasicLimitInformation.ActiveProcessLimit = 1;
        limits.ProcessMemoryLimit = limits.JobMemoryLimit = 256ull * 1024 * 1024;
        Need(SetInformationJobObject(job.value, JobObjectExtendedLimitInformation, &limits, sizeof(limits)), "job-limits");
        JOBOBJECT_BASIC_UI_RESTRICTIONS ui{}; ui.UIRestrictionsClass = 0xff;
        Need(SetInformationJobObject(job.value, JobObjectBasicUIRestrictions, &ui, sizeof(ui)), "job-ui-limits");
        SECURITY_ATTRIBUTES pipeSecurity{sizeof(SECURITY_ATTRIBUTES), nullptr, TRUE};
        Need(CreatePipe(&inputRead.value, &inputWrite.value, &pipeSecurity, 0), "input-pipe");
        Need(CreatePipe(&outputRead.value, &outputWrite.value, &pipeSecurity, 0), "output-pipe");
        Need(SetHandleInformation(outputRead.value, HANDLE_FLAG_INHERIT, 0), "pipe-noninherit");
        Need(SetHandleInformation(inputWrite.value, HANDLE_FLAG_INHERIT, 0), "pipe-noninherit");
        SIZE_T size = 0; InitializeProcThreadAttributeList(nullptr, 6, 0, &size);
        if (GetLastError() != ERROR_INSUFFICIENT_BUFFER || !size || size > 65536) throw Failure{"attribute-size", 0};
        attributeStorage.resize(size); attributes = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(attributeStorage.data());
        Need(InitializeProcThreadAttributeList(attributes, 6, 0, &size), "attribute-init"); attributesInitialized = true;
        SECURITY_CAPABILITIES caps{}; caps.AppContainerSid = sid;
        DWORD lpac = PROCESS_CREATION_ALL_APPLICATION_PACKAGES_OPT_OUT, childPolicy = PROCESS_CREATION_CHILD_PROCESS_RESTRICTED;
        // Trusted loader initializes system DLLs first. Win32k is irreversibly
        // disabled by the fixed bootstrap; host checks before releasing fixtures.
        DWORD64 mitigations = PROCESS_CREATION_MITIGATION_POLICY_DEP_ENABLE |
            PROCESS_CREATION_MITIGATION_POLICY_EXTENSION_POINT_DISABLE_ALWAYS_ON;
        HANDLE inherited[] = {inputRead.value, outputWrite.value};
        auto attr = [&](DWORD_PTR key, void* value, SIZE_T bytes, const char* label) { Need(UpdateProcThreadAttribute(attributes, 0, key, value, bytes, nullptr, nullptr), label); };
        attr(PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES, &caps, sizeof(caps), "attribute-capabilities");
        attr(PROC_THREAD_ATTRIBUTE_ALL_APPLICATION_PACKAGES_POLICY, &lpac, sizeof(lpac), "attribute-lpac");
        attr(PROC_THREAD_ATTRIBUTE_MITIGATION_POLICY, &mitigations, sizeof(mitigations), "attribute-mitigations");
        attr(PROC_THREAD_ATTRIBUTE_CHILD_PROCESS_POLICY, &childPolicy, sizeof(childPolicy), "attribute-children");
        attr(PROC_THREAD_ATTRIBUTE_HANDLE_LIST, inherited, sizeof(inherited), "attribute-handles");
        attr(PROC_THREAD_ATTRIBUTE_JOB_LIST, &job.value, sizeof(job.value), "attribute-job");
        const std::wstring desktopName = PrivateDesktop(sid, privateStation, privateDesktop);
        STARTUPINFOEXW startup{}; startup.StartupInfo.cb = sizeof(startup); startup.lpAttributeList = attributes;
        startup.StartupInfo.lpDesktop = const_cast<LPWSTR>(desktopName.c_str());
        startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES; startup.StartupInfo.hStdInput = inputRead.value;
        startup.StartupInfo.hStdOutput = startup.StartupInfo.hStdError = outputWrite.value;
        const std::wstring image = root + L"\\runtime\\" + (fixture == L"native" ? L"native-probe.exe" : L"node.exe");
        NoReparse(image);
        std::wstring command = Quote(image);
        if (fixture == L"native") command += L" " + Quote(root + L"\\denied\\canary.txt");
        else command += L" --max-old-space-size=64 " + Quote(root + L"\\runtime\\bootstrap.cjs") + L" " + fixture + L" " + argv[3];
        auto environment = EnvironmentBlock(root); PROCESS_INFORMATION pi{};
        BOOL made = CreateProcessW(image.c_str(), &command[0], nullptr, nullptr, TRUE,
            EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT | CREATE_SUSPENDED | CREATE_NO_WINDOW,
            environment.data(), (root + L"\\workspace").c_str(), &startup.StartupInfo, &pi);
        DWORD createError = GetLastError(); DeleteProcThreadAttributeList(attributes); attributesInitialized = false; attributes = nullptr;
        if (!made) throw Failure{"create-suspended-process", createError};
        process.value = pi.hProcess; thread.value = pi.hThread; outputWrite.reset(); inputRead.reset();
        Handle token; Need(OpenProcessToken(process.value, TOKEN_QUERY, &token.value), "open-child-token");
        if (TokenDword(token.value, TokenIsAppContainer, "token-appcontainer") != 1) throw Failure{"token-not-appcontainer", 0};
        if (!LpacToken(token.value)) throw Failure{"token-not-lpac", 0};
        DWORD countBytes = 0; GetTokenInformation(token.value, TokenCapabilities, nullptr, 0, &countBytes);
        if (!countBytes || countBytes > 65536) throw Failure{"token-capabilities-size", 0};
        std::vector<BYTE> groups(countBytes); Need(GetTokenInformation(token.value, TokenCapabilities, groups.data(), countBytes, &countBytes), "token-capabilities");
        if (reinterpret_cast<TOKEN_GROUPS*>(groups.data())->GroupCount != 0) throw Failure{"unexpected-capabilities", 0};
        BOOL inJob = FALSE; Need(IsProcessInJob(process.value, job.value, &inJob), "query-job"); if (!inJob) throw Failure{"not-in-job", 0};
        PROCESS_MITIGATION_EXTENSION_POINT_DISABLE_POLICY extension{};
        Need(GetProcessMitigationPolicy(process.value, ProcessExtensionPointDisablePolicy, &extension, sizeof(extension)), "query-extensions");
        if (!extension.DisableExtensionPoints) throw Failure{"missing-mitigation", 0};
        reader = std::thread([&]() {
            char bytes[4096]; DWORD got = 0;
            while (ReadFile(outputRead.value, bytes, sizeof(bytes), &got, nullptr) && got) {
                size_t available = 65536 - output.size(); output.append(bytes, std::min<size_t>(got, available));
                if (got > available) overflow.store(true);
            }
        });
        if (ResumeThread(thread.value) == static_cast<DWORD>(-1)) throw Failure{"resume-thread", GetLastError()};
        resumed = true; ULONGLONG bootstrapStarted = GetTickCount64();
        for (;;) {
            PROCESS_MITIGATION_SYSTEM_CALL_DISABLE_POLICY win32k{};
            Need(GetProcessMitigationPolicy(process.value, ProcessSystemCallDisablePolicy, &win32k, sizeof(win32k)), "query-win32k");
            if (win32k.DisallowWin32kSystemCalls) break;
            if (WaitForSingleObject(process.value, 10) == WAIT_OBJECT_0) throw Failure{"bootstrap-exited-before-lockdown", 0};
            if (GetTickCount64() - bootstrapStarted >= 10000) { timedOut = true; throw Failure{"bootstrap-lockdown-timeout", 0}; }
        }
        preflight = true; DWORD sent = 0; const char go = 'G';
        Need(WriteFile(inputWrite.value, &go, 1, &sent, nullptr) && sent == 1, "release-fixture");
        fixtureReleased = true; inputWrite.reset();
        ULONGLONG started = GetTickCount64();
        while (WaitForSingleObject(process.value, 10) == WAIT_TIMEOUT) {
            if (overflow.load() || GetTickCount64() - started >= deadlineMs) {
                timedOut = !overflow.load(); Need(TerminateJobObject(job.value, 9), "terminate-bounded-job"); break;
            }
        }
        processExited = WaitForSingleObject(process.value, 5000) == WAIT_OBJECT_0;
        if (!processExited) throw Failure{"child-not-exited", 0};
        Need(GetExitCodeProcess(process.value, &exitCode), "child-exit-code"); reader.join();
        Save(root + L"\\control\\child-output.bin", output); stage = "child-exited";
    } catch (const Failure& failure) { stage = failure.stage; code = failure.code; }
      catch (...) { stage = "local-probe-failed"; code = 0; }
    if (attributesInitialized && attributes) DeleteProcThreadAttributeList(attributes);
    if (job.value) TerminateJobObject(job.value, 9);
    if (process.value) { processExited = WaitForSingleObject(process.value, 5000) == WAIT_OBJECT_0; if (processExited) GetExitCodeProcess(process.value, &exitCode); }
    outputWrite.reset(); inputRead.reset(); inputWrite.reset();
    if (reader.joinable()) reader.join();
    outputRead.reset(); thread.reset(); process.reset(); job.reset();
    if (privateDesktop) CloseDesktop(privateDesktop);
    if (privateStation) CloseWindowStation(privateStation);
    if (sid) FreeSid(sid);
    if (profileCreated) { cleanupCode = DeleteAppContainerProfile(profile.c_str()); profileDeleted = SUCCEEDED(cleanupCode); }
    std::cout << "{\"kind\":\"local-windows-isolation-probe\",\"stage\":\"" << stage << "\",\"errorCode\":" << code
        << ",\"profileCreated\":" << (profileCreated ? "true" : "false") << ",\"profileDeleted\":" << (profileDeleted ? "true" : "false")
        << ",\"cleanupCode\":" << static_cast<DWORD>(cleanupCode) << ",\"preflightPassed\":" << (preflight ? "true" : "false")
        << ",\"childResumed\":" << (resumed ? "true" : "false") << ",\"fixtureReleased\":" << (fixtureReleased ? "true" : "false") << ",\"processExited\":" << (processExited ? "true" : "false")
        << ",\"timedOut\":" << (timedOut ? "true" : "false") << ",\"outputLimitHit\":" << (overflow.load() ? "true" : "false")
        << ",\"outputBytes\":" << output.size() << ",\"exitCode\":" << exitCode << "}" << std::endl;
    return preflight && fixtureReleased && processExited && profileDeleted ? 0 : 1;
}
