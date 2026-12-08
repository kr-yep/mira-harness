import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { isAbsolute } from 'node:path';
import type { PrivacyVault, PrivacyRules } from '../privacy/privacy-filter.ts';

export type McpServerConfig = Readonly<{
  id: string;
  command: string;
  args?: readonly string[];
  envAllowlist?: readonly string[];
  timeoutMs?: number;
  description?: string;
  /** Only explicitly verified idempotent read-only MCP servers may be marked safe for Durable replay. Defaults to false ('unsafe'). */
  readOnly?: boolean;
}>;

export type McpToolSpec = Readonly<{
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}>;

export type McpCallResult = Readonly<{
  text: string;
  isError: boolean;
}>;

const MAX_SERVERS = 8;
const MAX_TOOLS_PER_SERVER = 32;
const MAX_RESULT_BYTES = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 120_000;
const SAFE_ENV_KEYS = ['PATH', 'Path', 'SystemRoot', 'COMSPEC', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'LANG'] as const;

export function validateMcpServers(configs: readonly McpServerConfig[] | undefined): McpServerConfig[] {
  if (configs === undefined) return [];
  if (!Array.isArray(configs) || configs.length > MAX_SERVERS) throw Error('invalid-mcp-server-config');
  const seen = new Set<string>();
  return configs.map(cfg => {
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) throw Error('invalid-mcp-server-config');
    if (typeof cfg.id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,31}$/.test(cfg.id) || seen.has(cfg.id)) {
      throw Error('invalid-mcp-server-config');
    }
    seen.add(cfg.id);
    if (typeof cfg.command !== 'string' || !isAbsolute(cfg.command) || cfg.command.includes('\0')) {
      throw Error('invalid-mcp-server-config');
    }
    if (cfg.args !== undefined && (!Array.isArray(cfg.args) || cfg.args.length > 64 || cfg.args.some((a: unknown) => typeof a !== 'string' || a.includes('\0')))) {
      throw Error('invalid-mcp-server-config');
    }
    if (cfg.envAllowlist !== undefined && (!Array.isArray(cfg.envAllowlist) || cfg.envAllowlist.length > 16 ||
      cfg.envAllowlist.some((k: unknown) => typeof k !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(k)))) {
      throw Error('invalid-mcp-server-config');
    }
    const timeoutMs = cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > MAX_TIMEOUT_MS) {
      throw Error('invalid-mcp-server-config');
    }
    if (cfg.description !== undefined && (typeof cfg.description !== 'string' || cfg.description.length > 240)) {
      throw Error('invalid-mcp-server-config');
    }
    if (cfg.readOnly !== undefined && typeof cfg.readOnly !== 'boolean') {
      throw Error('invalid-mcp-server-config');
    }
    return Object.freeze({
      id: cfg.id,
      command: cfg.command,
      args: cfg.args ? Object.freeze([...cfg.args]) : Object.freeze([]),
      envAllowlist: cfg.envAllowlist ? Object.freeze([...cfg.envAllowlist]) : Object.freeze([]),
      timeoutMs,
      ...(cfg.description ? { description: cfg.description } : {}),
      ...(cfg.readOnly ? { readOnly: true } : {}),
    });
  });
}

function isolatedEnv(allowlist: readonly string[]): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const key of SAFE_ENV_KEYS) {
    if (process.env[key] !== undefined) out[key] = process.env[key];
  }
  for (const key of allowlist) {
    if (process.env[key] !== undefined) out[key] = process.env[key];
  }
  return out;
}

const SECRET_FIELD_KEY = /(?:pass(?:word|wd)?|pwd|secret|token|api[_-]?key|auth(?:orization)?|credential|cookie|private[_-]?key)/i;

function maskValue(value: unknown, vault: PrivacyVault, rules: PrivacyRules, fieldName?: string): unknown {
  if (typeof value === 'string') {
    if (fieldName && SECRET_FIELD_KEY.test(fieldName) && value.trim().length >= 2) {
      return vault.mask(value, { terms: [...rules.terms, value.trim()] }).text;
    }
    return vault.mask(value, rules).text;
  }
  if (Array.isArray(value)) return value.map(item => maskValue(item, vault, rules, fieldName));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      let safeKey = vault.mask(k, rules).text;
      if (Object.hasOwn(out, safeKey)) {
        let n = 2;
        while (Object.hasOwn(out, `${safeKey}_${n}`)) n++;
        safeKey = `${safeKey}_${n}`;
      }
      out[safeKey] = maskValue(v, vault, rules, k);
    }
    return out;
  }
  return value;
}

function clipUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const raw = Buffer.from(text, 'utf8');
  let cut = maxBytes;
  while (cut > 0 && ((raw[cut] ?? 0) & 0xc0) === 0x80) cut--;
  return raw.subarray(0, cut).toString('utf8') + '\n…[truncated]';
}

type PendingRpc = {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

/**
 * Minimal, zero-dependency, credential-isolated stdio MCP client (JSON-RPC 2.0 newline-delimited).
 * Enforces explicit allowlisted binaries, stripped environment variables, per-call timeouts,
 * bounded output sizes, and optional PrivacyVault masking.
 */
export class LocalMcpClient {
  readonly config: McpServerConfig;
  private proc: ChildProcessWithoutNullStreams | undefined;
  private nextId = 1;
  private buffer = '';
  private closed = false;
  private toolsCache: McpToolSpec[] = [];
  private readonly pending = new Map<number, PendingRpc>();

  constructor(config: McpServerConfig) {
    this.config = validateMcpServers([config])[0]!;
  }

  get tools(): readonly McpToolSpec[] {
    return this.toolsCache;
  }

  async connect(signal?: AbortSignal): Promise<readonly McpToolSpec[]> {
    if (this.closed) throw Error('mcp-client-closed');
    if (this.proc) return this.toolsCache;
    const proc = spawn(this.config.command, [...(this.config.args ?? [])], {
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
      env: isolatedEnv(this.config.envAllowlist ?? []),
    });
    this.proc = proc;

    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk: string) => this.onData(chunk));
    proc.stderr.on('data', () => { /* keep stderr drained to prevent blocking */ });
    proc.on('error', err => this.failAll(Error(`mcp-process-error:${err.message}`)));
    proc.on('exit', (code, sig) => {
      this.proc = undefined;
      this.failAll(Error(`mcp-process-exited:${code ?? sig ?? 'unknown'}`));
    });

    await this.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'mira-harness', version: '0.2.0' },
    }, signal);
    this.notify('notifications/initialized', {});

    const listed = await this.request('tools/list', {}, signal) as { tools?: unknown[] };
    const rawTools = Array.isArray(listed?.tools) ? listed.tools.slice(0, MAX_TOOLS_PER_SERVER) : [];
    const parsed: McpToolSpec[] = [];
    for (const item of rawTools) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const r = item as Record<string, unknown>;
      if (typeof r.name !== 'string' || !/^[A-Za-z0-9_.-]{1,64}$/.test(r.name)) continue;
      const description = typeof r.description === 'string' ? r.description.slice(0, 400) : `MCP tool ${r.name}`;
      const inputSchema = r.inputSchema && typeof r.inputSchema === 'object' && !Array.isArray(r.inputSchema)
        ? (r.inputSchema as Record<string, unknown>)
        : { type: 'object', properties: {} };
      parsed.push(Object.freeze({ name: r.name, description, inputSchema }));
    }
    this.toolsCache = parsed;
    return this.toolsCache;
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    options: { signal?: AbortSignal; privacy?: { vault: PrivacyVault; rules: PrivacyRules } } = {},
  ): Promise<McpCallResult> {
    if (this.closed || !this.proc) throw Error('mcp-not-connected');
    if (!this.toolsCache.some(t => t.name === name)) throw Error(`mcp-unknown-tool:${name}`);
    const safeArgs = options.privacy
      ? (maskValue(args, options.privacy.vault, options.privacy.rules) as Record<string, unknown>)
      : args;
    const raw = await this.request('tools/call', { name, arguments: safeArgs }, options.signal) as {
      content?: Array<{ type?: string; text?: string }>;
      isError?: boolean;
    };
    const parts = Array.isArray(raw?.content)
      ? raw.content.map(c => (c && typeof c === 'object' && typeof c.text === 'string' ? c.text : JSON.stringify(c)))
      : [typeof raw === 'string' ? raw : JSON.stringify(raw ?? {})];
    let text = clipUtf8(parts.join('\n'), MAX_RESULT_BYTES);
    if (options.privacy) text = options.privacy.vault.restore(text).text;
    return Object.freeze({ text, isError: raw?.isError === true });
  }

  async close(): Promise<void> {
    this.closed = true;
    this.failAll(Error('mcp-client-closed'));
    const proc = this.proc;
    this.proc = undefined;
    if (!proc) return;
    await new Promise<void>(resolve => {
      let done = false;
      const finish = () => { if (!done) { done = true; resolve(); } };
      const timer = setTimeout(() => {
        try { proc.kill('SIGKILL'); } catch {}
        finish();
      }, 1000);
      timer.unref();
      proc.once('exit', () => { clearTimeout(timer); finish(); });
      try { proc.stdin.end(); proc.kill(); } catch { clearTimeout(timer); finish(); }
    });
  }

  private notify(method: string, params: Record<string, unknown>): void {
    if (!this.proc?.stdin.writable) return;
    this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  }

  private request(method: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    if (!this.proc?.stdin.writable) return Promise.reject(Error('mcp-stdin-unavailable'));
    if (signal?.aborted) return Promise.reject(Error('mcp-aborted'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        clearTimeout(entry.timer);
        reject(Error('mcp-aborted'));
      };
      const timer = setTimeout(() => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        signal?.removeEventListener('abort', onAbort);
        reject(Error('mcp-request-timeout'));
      }, this.config.timeoutMs ?? DEFAULT_TIMEOUT_MS);
      timer.unref();
      signal?.addEventListener('abort', onAbort, { once: true });
      this.pending.set(id, {
        resolve: val => { signal?.removeEventListener('abort', onAbort); resolve(val); },
        reject: err => { signal?.removeEventListener('abort', onAbort); reject(err); },
        timer,
      });
      this.proc!.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  private onData(chunk: string): void {
    try {
      this.buffer += chunk;
      if (this.buffer.length > 2 * 1024 * 1024) {
        this.buffer = '';
        this.failAll(Error('mcp-frame-too-large'));
        return;
      }
      let idx: number;
      while ((idx = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, idx).trim();
        this.buffer = this.buffer.slice(idx + 1);
        if (!line) continue;
        let parsed: unknown;
        try { parsed = JSON.parse(line); } catch { continue; }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
        const msg = parsed as Record<string, unknown>;
        if (typeof msg.id !== 'number') continue;
        const entry = this.pending.get(msg.id);
        if (!entry) continue;
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error && typeof msg.error === 'object') {
          const errObj = msg.error as Record<string, unknown>;
          entry.reject(Error(`mcp-rpc-error:${String(errObj.message ?? errObj.code ?? 'unknown')}`));
        } else {
          entry.resolve(msg.result);
        }
      }
    } catch (error) {
      this.failAll(Error(`mcp-protocol-error:${error instanceof Error ? error.message : String(error)}`));
    }
  }

  private failAll(error: Error): void {
    for (const [id, entry] of this.pending) {
      this.pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(error);
    }
  }
}
