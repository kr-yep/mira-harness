#!/usr/bin/env bash
set -euo pipefail
# Requires pi and bash on PATH. Works in Git Bash and POSIX shells.
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
mkdir -p "$ROOT/.runtime"
SANDBOX="$(mktemp -d "$ROOT/.runtime/pi-smoke-XXXXXX")"
trap 'rm -rf "$SANDBOX"' EXIT
mkdir -p "$SANDBOX/agent" "$SANDBOX/work"
AGENT_DIR="$SANDBOX/agent"
if command -v cygpath >/dev/null 2>&1; then
  AGENT_DIR="$(cygpath -m "$AGENT_DIR")"
fi
export PI_CODING_AGENT_DIR="$AGENT_DIR"
export PI_OFFLINE=1
export PI_TELEMETRY=0
cd "$SANDBOX/work"
COMMON=(--offline --no-extensions --no-skills --no-context-files --no-approve --no-session
  -e "$ROOT/qualification/fixtures/offline-probe.ts" --provider personal-runtime-offline --model probe --tools read,write)
# Prevent MSYS from treating the slash command as a filesystem path.
MSYS2_ARG_CONV_EXCL='/runtime-status' pi "${COMMON[@]}" -e "$ROOT/extensions/personal-runtime.ts" -p /runtime-status > ../status.json 2> ../status.stderr
node --input-type=module -e '
  import {readFileSync} from "node:fs";
  // Pi redirects extension console output to stderr in non-interactive mode.
  const text=readFileSync("../status.json", "utf8") + readFileSync("../status.stderr", "utf8");
  const status=JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
  if(status.spendingProtectionActive !== false || status.catalog !== "missing-run-runtime-refresh") process.exit(1);
'
MSYS2_ARG_CONV_EXCL='/runtime-agent' pi "${COMMON[@]}" -e "$ROOT/extensions/personal-runtime.ts" -p '/runtime-agent status' > ../agent-status.json 2> ../agent-status.stderr
node --input-type=module -e '
  import {readFileSync} from "node:fs";
  const text=readFileSync("../agent-status.json", "utf8")+readFileSync("../agent-status.stderr", "utf8");
  const status=JSON.parse(text.slice(text.indexOf("{"),text.lastIndexOf("}")+1));
  if(status.normalPiProtected !== false || !Array.isArray(status.jobs)) process.exit(1);
'
pi "${COMMON[@]}" --mode json offline-proof > ../events.jsonl
node --input-type=module -e '
  import {readFileSync} from "node:fs";
  const events=readFileSync("../events.jsonl", "utf8").split("\n").filter(Boolean).map(JSON.parse);
  const messages=events.filter(e=>e.type === "message_end").map(e=>e.message);
  const assistant=messages.filter(m=>m.role === "assistant");
  if(assistant.length !== 3 || assistant.some(m=>m.provider !== "personal-runtime-offline" || m.usage.cost.total !== 0)) process.exit(1);
  const tools=messages.filter(m=>m.role === "toolResult");
  if(tools.length !== 2 || tools.some(m=>m.isError) || tools[0].toolName !== "write" || tools[1].toolName !== "read") process.exit(1);
  if(readFileSync("proof.txt", "utf8") !== "OFFLINE_TOOL_LOOP_OK\n") process.exit(1);
  if(!JSON.stringify(assistant.at(-1).content).includes("OFFLINE_TOOL_LOOP_OK")) process.exit(1);
  console.log("Pi smoke passed: command dispatch + scripted write/read loop; 0 API calls.");
'
