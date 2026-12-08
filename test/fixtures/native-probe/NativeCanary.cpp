// No clipboard content, keyboard state or pixels are ever read, even on failure.
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <cstdio>
static bool UiUnavailable() {
    HMODULE module = LoadLibraryExW(L"user32.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
    if (!module) return true;
    typedef HDC (WINAPI *GetDc)(HWND);
    typedef int (WINAPI *ReleaseDc)(HWND, HDC);
    auto get = reinterpret_cast<GetDc>(GetProcAddress(module, "GetDC"));
    auto release = reinterpret_cast<ReleaseDc>(GetProcAddress(module, "ReleaseDC"));
    if (!get || !release) { FreeLibrary(module); return false; }
    HDC dc = get(nullptr); bool denied = dc == nullptr;
    if (dc) release(nullptr, dc); // Never read any pixels.
    FreeLibrary(module); return denied;
}
int wmain(int argc, wchar_t** argv) {
    SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX);
    if (argc != 2) return 2;
    PROCESS_MITIGATION_SYSTEM_CALL_DISABLE_POLICY policy{}; policy.DisallowWin32kSystemCalls = 1;
    if (!SetProcessMitigationPolicy(ProcessSystemCallDisablePolicy, &policy, sizeof(policy))) return static_cast<int>(0xe1000001);
    char go = 0; DWORD got = 0;
    if (!ReadFile(GetStdHandle(STD_INPUT_HANDLE), &go, 1, &got, nullptr) || got != 1 || go != 'G') return 2;
    std::puts("{\"nativeStarted\":true}"); std::fflush(stdout);
    HANDLE file = CreateFileW(argv[1], GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING, 0, nullptr);
    const bool fileDenied = file == INVALID_HANDLE_VALUE && GetLastError() == ERROR_ACCESS_DENIED;
    if (file != INVALID_HANDLE_VALUE) CloseHandle(file); // Never read it if the boundary fails.
    HKEY key = nullptr;
    LSTATUS status = RegOpenKeyExW(HKEY_LOCAL_MACHINE, L"SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion", 0, KEY_QUERY_VALUE, &key);
    const bool registryDenied = status == ERROR_ACCESS_DENIED;
    if (status == ERROR_SUCCESS) RegCloseKey(key); // Never query real host values.
    const bool uiDenied = UiUnavailable();
    std::printf("{\"nativeFileDenied\":%s,\"registryDenied\":%s,\"uiUnavailable\":%s}\n",
        fileDenied ? "true" : "false", registryDenied ? "true" : "false", uiDenied ? "true" : "false");
    return 0;
}
