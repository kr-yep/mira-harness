// Owner-controlled bootstrap module. No Node ABI calls or new dependencies.
// N-API v1 registration ABI: opaque env / exports pointers; return unchanged exports.
// It must run before any fixture/untrusted JS, then the host independently checks
// the mitigation while JS blocks on a private stdin pipe awaiting release.
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
struct napi_env__; struct napi_value__;
extern "C" __declspec(dllexport) int node_api_module_get_api_version_v1() { return 1; }
extern "C" __declspec(dllexport) napi_value__* napi_register_module_v1(napi_env__*, napi_value__* exports) {
    PROCESS_MITIGATION_SYSTEM_CALL_DISABLE_POLICY policy{}; policy.DisallowWin32kSystemCalls = 1;
    if (!SetProcessMitigationPolicy(ProcessSystemCallDisablePolicy, &policy, sizeof(policy))) TerminateProcess(GetCurrentProcess(), 0xe1000001);
    return exports;
}
