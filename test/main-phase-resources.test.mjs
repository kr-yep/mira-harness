import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runBrowserApp} from './browser-app-loader.mjs';

class Element {
  children = [];
  attributes = {};
  dataset = {};
  listeners = {};
  value = '';
  hidden = false;
  checked = false;
  text = '';
  scrollHeight = 0;
  scrollTop = 0;
  clientHeight = 0;
  classList = {add() {}, remove() {}};
  set textContent(v) {
    this.text = String(v);
    this.children = [];
  }
  get textContent() {
    return this.text + this.children.map(c => c.textContent).join('');
  }
  set innerHTML(_) {
    throw Error('Unsafe HTML rendering');
  }
  append(...v) {
    this.children.push(...v);
  }
  replaceChildren(...v) {
    this.text = '';
    this.children = v;
  }
  setAttribute(k, v) {
    this.attributes[k] = v;
  }
  addEventListener(k, v) {
    this.listeners[k] = v;
  }
  focus() {}
}

const base = () => ({
  observedAt: Date.now(),
  main: {
    provider: 'openai-codex',
    model: 'gpt-6-astra',
    thinking: 'high',
    counted: 3,
    maxCalls: 10,
    remainingCalls: 7,
    expired: false,
    unresolved: 0,
    accountQuota: 'not-observed'
  },
  workers: {
    agy: {
      remainingCalls: 2,
      expired: false,
      models: {'gemini-3.8-flash-low': 'gemini'},
      pools: {gemini: {held: 0, needsReconciliation: false, quotaExhausted: false, rateLimited: false}}
    },
    pi: null
  },
  openRouter: {
    connected: false,
    ledgerConfigured: false,
    spentUsd: null,
    monthlyLimitUsd: 50,
    accountUsageObserved: false
  }
});

function findMainGroup(statusElement) {
  assert.ok(statusElement, 'resource-status element must exist');
  const group = statusElement.children.find(child => {
    return child.children.some(grandchild => grandchild.textContent.includes('目前的主要模型'));
  });
  assert.ok(group, 'Main resource group must be rendered inside resource-status');
  return group;
}

function findRowByLabel(groupElement, label) {
  const row = groupElement.children.find(child => {
    const text = child.textContent.trim();
    return text.startsWith(label) || text.includes(label);
  });
  return row ? row.textContent : null;
}

async function client(resources, extra = {}) {
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  const elements = new Map([...html.matchAll(/id="([^"]+)"/g)].map(([, id]) => [id, new Element()]));
  assert.ok(elements.has('resource-status'), 'Provide an accessible resource-status region inside work details');
  const calls = [];
  const ticks = [];
  const storage = {getItem() { return null; }, setItem() {}, removeItem() {}};
  const state = {
    workId: 'resource-test',
    revision: 1,
    inputs: [],
    calls: [],
    workers: [],
    paused: false,
    running: 0,
    resources,
    ...extra
  };
  const sandbox = {
    document: {
      getElementById: id => elements.get(id),
      createElement: () => new Element()
    },
    URLSearchParams,
    console,
    crypto: {randomUUID: () => Math.random().toString()},
    EventSource: class {
      addEventListener() {}
      close() {}
    },
    setInterval(fn) {
      ticks.push(fn);
    },
    localStorage: storage,
    sessionStorage: storage,
    confirm: () => false,
    fetch: async (path, options = {}) => {
      calls.push({path, method: options.method || 'GET'});
      const value = path === '/api/session'
        ? {csrf: 'test'}
        : path.startsWith('/api/state')
        ? state
        : path === '/api/logout'
        ? {}
        : {error: 'not-configured'};
      return {ok: !value.error, status: value.error ? 404 : 200, json: async () => value};
    }
  };
  await runBrowserApp(sandbox);
  return {
    elements,
    calls,
    ticks,
    state,
    text: () => elements.get('resource-status').textContent,
    getMainGroup: () => findMainGroup(elements.get('resource-status'))
  };
}


test('the Main row ignores phase-era fields', async () => {
  const resources = base();
  resources.main.thinking = 'high';
  resources.main.defaultThinking = 'medium';
  resources.main.phase = {id: 'phase-plan', reason: 'old row', nextPrompt: 'hidden prompt'};
  const {calls, text, getMainGroup} = await client(resources);
  void getMainGroup;void findRowByLabel;
  assert.match(text(), /主模型/);
  assert.doesNotMatch(text(), /預設推理強度|接下來的推理強度|hidden prompt|phase-plan/);
  assert.ok(calls.length > 0);
  assert.ok(calls.every(c => c.method === 'GET'));
});
