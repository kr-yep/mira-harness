import { createHash } from 'node:crypto';
import {readFileSync} from 'node:fs';
import { pathToFileURL } from 'node:url';
import { createModels, fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import { anthropicProvider } from '@earendil-works/pi-ai/providers/anthropic';
import { mainInitialSystemMessages } from '../../src/runtime/usage/main-request-budget.ts';
import { projectDurableContext, readDurableToolOutput } from '../../src/runtime/context/context-projection.ts';

const piAiPkg = JSON.parse(readFileSync(new URL('../package.json',import.meta.resolve('@earendil-works/pi-ai')),'utf8'));
const sdkVersion = piAiPkg.version;

const sha256 = (str) => createHash('sha256').update(str).digest('hex');

class SentinelError extends Error {
  constructor() {
    super('SENTINEL_CAPTURE_ABORT');
    this.name = 'SentinelError';
  }
}
const SENTINEL = new SentinelError();

export const bootstrapTools = [
  {
    name: 'list_capabilities',
    description: 'List bootstrap capabilities',
    parameters: { type: 'object', properties: { filter: { type: 'string' } }, additionalProperties: false }
  },
  {
    name: 'read_capability',
    description: 'Read capability definition',
    parameters: { type: 'object', properties: { capability: { type: 'string' } }, required: ['capability'], additionalProperties: false }
  },
  {
    name: 'read_resources',
    description: 'Read live turn resources',
    parameters: { type: 'object', properties: {}, additionalProperties: false }
  }
];

export const deltaTools = [
  {
    name: 'read_workspace',
    description: 'Read file content from workspace',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false }
  },
  {
    name: 'read_context',
    description: 'Read protected context handle',
    parameters: { type: 'object', properties: { ref: { type: 'string' } }, required: ['ref'], additionalProperties: false }
  },
  {
    name: 'read_document_page',
    description: 'Read document page with receipt',
    parameters: { type: 'object', properties: { documentId: { type: 'string' }, pageNo: { type: 'integer' } }, required: ['documentId', 'pageNo'], additionalProperties: false }
  }
];

const makeSyntheticBody = (tag, len = 5200) => (tag + ': ' + 'counterfactual-payload-chunk-'.repeat(Math.ceil(len / 30))).slice(0, len);

export function buildSyntheticTranscriptTape(model) {
  const makeAsst = (id, name, args, ts) => {
    const tc = fauxToolCall(name, args, { id });
    const m = fauxAssistantMessage(tc, { stopReason: 'toolUse' });
    m.api = model.api;
    m.provider = model.provider;
    m.model = model.id;
    m.timestamp = ts;
    return m;
  };
  const makeResult = (toolCallId, toolName, text, isError = false, details, ts) => ({
    role: 'toolResult',
    toolCallId,
    toolName,
    content: [{ type: 'text', text }],
    timestamp: ts,
    isError,
    ...(details !== undefined ? { details } : {})
  });

  const initialBudget = {
    maxCalls: 50,
    counted: 0,
    remainingCalls: 50,
    expiresAt: 1800000000000,
    expired: false,
    protocol: 'synthetic-planning-observation'
  };

  const tape = [
    { role: 'user', content: 'Synthetic query: analyze workspace files and document.', timestamp: 100 },
    {
      role: 'system',
      content: 'Mira agent baseline instructions.',
      timestamp: 200,
      sections: { main_request_budget: '<main_request_budget>\n'+JSON.stringify(initialBudget)+'\n</main_request_budget>', mira: 'stable-counterfactual-mira-v1' },
      toolsAdded: bootstrapTools
    },
    makeAsst('call_boot_0', 'read_capability', { capability: 'workspace' }, 300),
    makeResult('call_boot_0', 'read_capability', 'Capability workspace ready with read_workspace, read_context, read_document_page', false, undefined, 310),
    { role: 'system', content: '', timestamp: 320, toolsAdded: deltaTools }
  ];

  const rounds = [
    { id: 'call_ord_1', name: 'read_workspace', args: { path: 'src/module1.ts' }, body: makeSyntheticBody('ord_1'), err: false },
    { id: 'call_ord_2', name: 'read_workspace', args: { path: 'src/module2.ts' }, body: makeSyntheticBody('ord_2'), err: false },
    { id: 'call_err_1', name: 'read_workspace', args: { path: 'src/broken.ts' }, body: makeSyntheticBody('err_1'), err: true },
    { id: 'call_ord_3', name: 'read_workspace', args: { path: 'src/module3.ts' }, body: makeSyntheticBody('ord_3'), err: false },
    { id: 'call_ctx_1', name: 'read_context', args: { ref: 'ctx-protected-1' }, body: makeSyntheticBody('ctx_1'), err: false },
    { id: 'call_ord_4', name: 'read_workspace', args: { path: 'src/module4.ts' }, body: makeSyntheticBody('ord_4'), err: false },
    { id: 'call_doc_1', name: 'read_document_page', args: { documentId: 'doc-001', pageNo: 1 }, body: makeSyntheticBody('doc_1'), err: false, details: { documentReceiptId: 'receipt-synthetic-001' } },
    { id: 'call_ord_5', name: 'read_workspace', args: { path: 'src/module5.ts' }, body: makeSyntheticBody('ord_5'), err: false },
    { id: 'call_ord_6', name: 'read_workspace', args: { path: 'src/module6.ts' }, body: makeSyntheticBody('ord_6'), err: false },
    { id: 'call_ord_7', name: 'read_workspace', args: { path: 'src/module7.ts' }, body: makeSyntheticBody('ord_7'), err: false },
    { id: 'call_ord_8', name: 'read_workspace', args: { path: 'src/module8.ts' }, body: makeSyntheticBody('ord_8'), err: false }
  ];

  let ts = 400;
  for (const r of rounds) {
    tape.push(makeAsst(r.id, r.name, r.args, ts++));
    tape.push(makeResult(r.id, r.name, r.body, r.err, r.details, ts++));
  }

  const nextBudget = {
    maxCalls: 50,
    counted: 13,
    remainingCalls: 37,
    expiresAt: 1800000000000,
    expired: false,
    protocol: 'synthetic-planning-observation'
  };
  tape.push({ role: 'system', content: '', timestamp: 9000, sections: { main_request_budget: '<main_request_budget>\n'+JSON.stringify(nextBudget)+'\n</main_request_budget>' } });
  tape.push({ role: 'user', content: 'Synthetic next user input turn 2 question.', timestamp: 9001 });

  return tape;
}

function stripCacheControl(obj) {
  if (!obj || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) return obj.map(stripCacheControl);
  const res = {};
  for (const [k, v] of Object.entries(obj)) {
    if (k === 'cache_control' || (k === 'output_config' && (!v || Object.keys(v).length === 0))) continue;
    res[k] = stripCacheControl(v);
  }
  return res;
}

function findCacheControlPaths(obj, path = '', acc = []) {
  if (!obj || typeof obj !== 'object') return acc;
  if (Array.isArray(obj)) {
    obj.forEach((item, idx) => findCacheControlPaths(item, `${path}[${idx}]`, acc));
    return acc;
  }
  for (const [k, v] of Object.entries(obj)) {
    const nextPath = path ? `${path}.${k}` : k;
    if (k === 'cache_control') acc.push(nextPath);
    else findCacheControlPaths(v, nextPath, acc);
  }
  return acc;
}

function countNativeToolAdditions(messages) {
  let count = 0;
  for (const m of messages ?? []) {
    const content = Array.isArray(m.content) ? m.content : [];
    for (const b of content) {
      if (b.type === 'tool_addition') {
        if (Array.isArray(b.tools)) count += b.tools.length;
        else count += 1;
      }
    }
  }
  return count;
}

function normalizeMessageBlocks(messages) {
  const blocks = [];
  for (const m of messages ?? []) {
    let content = m.content;
    if (typeof content === 'string') {
      content = [{ type: 'text', text: content }];
    } else if (!Array.isArray(content)) {
      content = content ? [content] : [];
    }
    for (const b of content) {
      const cleanBlock = stripCacheControl(b);
      blocks.push({ role: m.role, block: cleanBlock });
    }
  }
  return blocks;
}

export const matrixCells = {
  B0: { budget: 'legacy', order: 'unhoisted', projection: 3, disclosure: 'on-demand' },
  B1: { budget: 'durable', order: 'unhoisted', projection: 3, disclosure: 'on-demand' },
  B2: { budget: 'legacy', order: 'hoisted', projection: 3, disclosure: 'on-demand', invalidProductionPolicy: true },
  B3: { budget: 'durable', order: 'hoisted', projection: 3, disclosure: 'on-demand' },
  P0: { budget: 'durable', order: 'hoisted', projection: 'off', disclosure: 'on-demand' },
  P1: { budget: 'durable', order: 'hoisted', projection: 1, disclosure: 'on-demand' },
  T0: { budget: 'durable', order: 'hoisted', projection: 3, disclosure: 'upfront', diagnosticOnly:true,earlyAdvertisedToolsDiffer:true }
};

export async function runOfflineMatrix() {
  const originalFetch = globalThis.fetch;
  let fetchAttempted = 0;
  globalThis.fetch = () => {
    fetchAttempted++;
    throw new Error('fetch-strictly-forbidden-in-offline-matrix');
  };

  try {
    const models = createModels();
    models.setProvider(anthropicProvider());
    const model = models.getModel('anthropic', 'claude-opus-5-5');
    if (model.compat?.supportsMidConvoSystemMessages !== true || model.compat?.supportsMidConvoToolChanges !== true) {
      throw new Error('expected-claude-opus-native-compat-flags-true');
    }

    const originalTape = buildSyntheticTranscriptTape(model);
    const initialTapeDigest = sha256(JSON.stringify(originalTape));

    const genIndices = [1, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22, 24, 26, 28];
    const results = {};
    let totalProtectionChecks = 0;
    let totalRecallChecks = 0;

    for (const [cellId, cfg] of Object.entries(matrixCells)) {
      const cellGens = [];
      const scope = `scope:${cellId}`;
      let prevGenRecord = null;

      for (let gIdx = 0; gIdx < genIndices.length; gIdx++) {
        const sliceLen = genIndices[gIdx] + 1;
        let msgs = structuredClone(originalTape.slice(0, sliceLen));

        if (cfg.disclosure === 'upfront') {
          const baselineIdx = msgs.findIndex((m) => m.role === 'system');
          if (baselineIdx !== -1) {
            msgs[baselineIdx] = { ...msgs[baselineIdx], toolsAdded: [...bootstrapTools, ...deltaTools] };
            for (let i = baselineIdx + 1; i < msgs.length; i++) {
              if (msgs[i].role === 'system' && msgs[i].toolsAdded) {
                msgs[i] = { ...msgs[i], toolsAdded: [] };
              }
            }
          }
        }

        if (cfg.budget === 'legacy') {
          for (const m of msgs) {
            if (m.sections && 'main_request_budget' in m.sections) {
              const s = { ...m.sections };
              delete s.main_request_budget;
              m.sections = s;
            }
          }
          const lastSysIdx = msgs.findLastIndex((m) => m.role === 'system');
          if (lastSysIdx !== -1) {
            const legB = {
              maxCalls: 50,
              counted: gIdx,
              remainingCalls: Math.max(0, 50 - gIdx),
              expiresAt: 1800000000000,
              expired: false,
              protocol: 'synthetic-planning-observation'
            };
            msgs[lastSysIdx].sections = {
              ...msgs[lastSysIdx].sections,
              main_request_budget: `<main_request_budget>\n${JSON.stringify(legB)}\n</main_request_budget>`
            };
          }
        }

        if (cfg.order === 'hoisted') {
          if (cfg.invalidProductionPolicy) {
            const sysIdx = msgs.findIndex((m) => m.role === 'system');
            if (sysIdx > 0) msgs = [msgs[sysIdx], ...msgs.slice(0, sysIdx), ...msgs.slice(sysIdx + 1)];
          } else {
            msgs = [...mainInitialSystemMessages(msgs)];
          }
        }

        const unprojected = structuredClone(msgs);
        let projectedMsgs = msgs;
        let archivedOutputs = 0;

        if (cfg.projection !== 'off') {
          const proj = projectDurableContext(scope, msgs, cfg.projection);
          projectedMsgs = proj.messages;
          archivedOutputs = proj.stats?.archivedOutputs ?? 0;

          for (const m of projectedMsgs) {
            if (m.role === 'toolResult') {
              const orig = unprojected.find((u) => u.toolCallId === m.toolCallId);
              if (!orig) throw new Error(`unprojected-message-missing:${m.toolCallId}`);
              if (orig.isError || orig.toolName === 'read_context' || orig.details?.documentReceiptId) {
                if (JSON.stringify(m) !== JSON.stringify(orig)) {
                  throw new Error(`protected-invariant-violated:${orig.toolName}:${orig.toolCallId}`);
                }
                totalProtectionChecks++;
              } else if (m.content[0]?.text?.startsWith('{"kind":"earlier-tool-output"')) {
                const marker = JSON.parse(m.content[0].text);
                const recalled = readDurableToolOutput(scope, unprojected, { ref: marker.ref, limit: 8000 });
                if (recalled.text !== orig.content[0].text) {
                  throw new Error(`recall-mismatch-for-ref:${marker.ref}`);
                }
                totalRecallChecks++;
              }
            }
          }
        }

        let captured = null;
        try {
          await models.streamSimple(
            model,
            { messages: projectedMsgs },
            {
              apiKey: 'sk-ant-oat01-OFFLINE-DUMMY',
              maxRetries: 0,
              onPayload: (payload) => {
                captured = structuredClone(payload);
                throw SENTINEL;
              }
            }
          ).result();
        } catch (err) {
          if (err !== SENTINEL && err?.name !== 'SentinelError' && !String(err?.message ?? err).includes('SENTINEL_CAPTURE_ABORT')) {
            throw err;
          }
        }
        if (!captured) throw new Error('payload-capture-failed');

        const rawJson = JSON.stringify(captured);
        const serializedSDKPayloadJsonBytes = Buffer.byteLength(rawJson, 'utf8');
        const activeToolDeclarationsCount = Array.isArray(captured.tools) ? captured.tools.length : 0;
        const nativeToolAdditionCount = countNativeToolAdditions(captured.messages);

        const cleanSys = stripCacheControl(captured.system);
        const cleanTools = stripCacheControl(captured.tools);
        const topSystemHash = sha256(JSON.stringify(cleanSys));
        const topToolsHash = sha256(JSON.stringify(cleanTools));
        const topSystemToolsHash = sha256(JSON.stringify({ system: cleanSys, tools: cleanTools }));
        const stableWithPreviousSystemTools = prevGenRecord ? prevGenRecord.topSystemToolsHash === topSystemToolsHash : true;

        const normBlocks = normalizeMessageBlocks(captured.messages);
        const prevNorm = prevGenRecord ? prevGenRecord.normBlocks : [];
        let commonPrefixBlockCount = 0;
        let firstDivergentBlockIndex = null;
        const minBlocks = Math.min(normBlocks.length, prevNorm.length);
        for (let b = 0; b < minBlocks; b++) {
          if (JSON.stringify(normBlocks[b]) === JSON.stringify(prevNorm[b])) {
            commonPrefixBlockCount++;
          } else {
            firstDivergentBlockIndex = b;
            break;
          }
        }
        if (firstDivergentBlockIndex === null && normBlocks.length !== prevNorm.length) {
          firstDivergentBlockIndex = minBlocks;
        }

        const curNormStr = JSON.stringify(normBlocks);
        const prevNormStr = prevGenRecord ? JSON.stringify(prevNorm) : '';
        let lcpLen = 0;
        while (lcpLen < curNormStr.length && lcpLen < prevNormStr.length && curNormStr.charCodeAt(lcpLen) === prevNormStr.charCodeAt(lcpLen)) {
          lcpLen++;
        }
        const normalizedMessagesLcpBytes = Buffer.byteLength(curNormStr.slice(0, lcpLen), 'utf8');

        const cacheControlLocations = findCacheControlPaths(captured);

        const genData = {
          generationPoint: gIdx + 1,
          serializedSDKPayloadJsonBytes,
          activeToolDeclarationsCount,
          nativeToolAdditionCount,
          archivedOutputs,
          topSystemHash,
          topToolsHash,
          topSystemToolsHash,
          stableWithPreviousSystemTools,
          commonPrefixBlockCount,
          firstDivergentBlockIndex,
          normalizedMessagesLcpBytes,
          cacheControlLocations,
          normBlocks
        };
        cellGens.push(genData);
        prevGenRecord = genData;
      }

      const cleanGens = cellGens.map(({ normBlocks, ...rest }) => rest);
      results[cellId] = {
        policy: cfg,
        generations: cleanGens,
        allTopSystemToolsStable: cleanGens.every((g) => g.topSystemToolsHash === cleanGens[0].topSystemToolsHash)
      };
    }

    const postTapeDigest = sha256(JSON.stringify(originalTape));
    if(fetchAttempted!==0)throw Error('offline-matrix-attempted-network');
    if (initialTapeDigest !== postTapeDigest) {
      throw new Error('source-tape-mutation-detected');
    }

    return {
      units:{payload:'serialized SDK params JSON UTF-8 bytes, not HTTP wire bytes or tokens',prefix:'normalized message content blocks and their serialized JSON UTF-8 common prefix; cache_control excluded'},
      limits:['Synthetic counterfactuals, not exact historical production requests or Mira task acceptance.',
        'No provider cache hit, credit, billing, latency or quality measurement.',
        'T0 changes early advertised schemas while keeping the scripted transcript fixed; no claim of identical early tool exposure or production recommendation.',
        'Protected synthetic receipt preservation does not validate DocumentTools authority. B2 is not a valid production budget policy.'],
      fixtureClass: 'counterfactual-synthetic-tape',
      sdkVersion,
      model: {
        id: model.id,
        provider: model.provider,
        api: model.api,
        compat: model.compat
      },
      globalZeroFetch: fetchAttempted === 0,
      globalZeroRealInference: true,
      noSourceMutation: initialTapeDigest === postTapeDigest,
      assertionSummary: {
        matrixCellsEvaluated: Object.keys(results).length,
        totalGenerationsEvaluated: Object.keys(results).length * genIndices.length,
        protectionChecksPassed: totalProtectionChecks,
        recallChecksPassed: totalRecallChecks
      },
      cells: results
    };
  } finally {
    globalThis.fetch = originalFetch;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runOfflineMatrix()
    .then((summary) => {
      process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
    })
    .catch((err) => {
      console.error(err);
      process.exitCode = 1;
    });
}
