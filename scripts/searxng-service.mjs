import { spawn } from 'node:child_process';

export function isLoopbackSearxng(webTools) {
  if (webTools?.enabled !== true || webTools.searchProvider !== 'searxng' ||
      typeof webTools.searxngUrl !== 'string') return false;
  const url = URL.parse(webTools.searxngUrl);
  return url?.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(url.hostname);
}

export function startSearxngKeepAlive(webTools, {
  platform = process.platform, spawnFn = spawn,
  distribution = 'Ubuntu-24.04', container = 'mira-searxng', log = console.warn,
} = {}) {
  if (platform !== 'win32' || !isLoopbackSearxng(webTools)) return null;

  let child;
  try {
    child = spawnFn('wsl.exe', ['-d', distribution, '-u', 'root', '--exec', 'sh', '-c',
      'i=0; while ! docker info >/dev/null 2>&1; do i=$((i+1)); [ "$i" -ge 30 ] && break; sleep 1; done; docker start "$1" >/dev/null && exec docker wait "$1"', '_', container],
      { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  } catch (error) {
    log(`無法啟動 SearXNG 的 WSL 程序（${error.message}）`);
    return null;
  }

  let stderr = '';
  let closing = false;
  let closed = false;
  child.stderr?.on?.('data', chunk => {
    const remaining = 2048 - stderr.length;
    if (remaining > 0) stderr += String(chunk).slice(0, remaining);
  });
  child.on('error', error => log(`SearXNG 的 WSL 程序發生錯誤（${error.message}）`));
  child.on('exit', (code, signal) => {
    if (!closing && code !== 0) {
      const detail = stderr.trim();
      log(`SearXNG 的 WSL 程序已結束（${signal ?? `結束碼 ${code}`}）${detail ? `。${detail}` : ''}`);
    }
  });
  return {
    close() {
      if (closed) return;
      closing = true;
      closed = true;
      if (!child.killed && child.exitCode === null) try { child.kill(); } catch {}
    },
  };
}
