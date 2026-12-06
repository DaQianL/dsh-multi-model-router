#!/usr/bin/env node
/**
 * 多模型调度内核（router daemon）
 *
 * 方案 B：由 DSH 插件把本进程作为独立子进程拉起。
 * 内核只做「判定 + 计划 + 记录 + 本地控制台」，不直接调用任何模型厂商。
 * 这样即使内核崩溃，DSH 宿主仍然活着；宿主重启也不会污染内核状态。
 *
 * 对外：
 *   - 只监听 127.0.0.1，端口由操作系统分配（0），避免写死端口冲突
 *   - 所有接口要求随机 token（Authorization / Cookie / 查询参数）
 *   - stdout 首行输出 `MMR_READY {json}` 供宿主完成握手
 *   - 退出前删除 daemon.json，宿主可据此判断陈旧实例
 */
import http from 'node:http';
import {
  appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync,
  renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { route, matchRisk } from './core/gate.mjs';
import { transcribeFile, synthesizeToFile } from './voice.mjs';
import { generateImage } from './media.mjs';
import { chatOnce, outputLimitInfo } from './chat.mjs';
import { runPipeline, ROLE_MODELS } from './pipeline.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const VERSION = (() => {
  try { return JSON.parse(readFileSync(join(HERE, 'package.json'), 'utf8')).version || '0.0.0'; }
  catch { return '0.0.0'; }
})();

const DATA_DIR = process.env.MMR_DATA_DIR || join(HERE, '.data');
const MANAGED = process.env.MMR_MANAGED === '1';
const STANDALONE = process.env.MMR_STANDALONE === '1';

const FILES = {
  settings: join(DATA_DIR, 'settings.json'),
  daemon: join(DATA_DIR, 'daemon.json'),
  decisions: join(DATA_DIR, 'decisions.jsonl'),
  tasks: join(DATA_DIR, 'tasks.jsonl'),
  log: join(DATA_DIR, 'daemon.log'),
};

mkdirSync(DATA_DIR, { recursive: true });

const MODELS = JSON.parse(readFileSync(join(HERE, 'core', 'models.json'), 'utf8')).models;
const GATES_CFG = JSON.parse(readFileSync(join(HERE, 'core', 'gates.json'), 'utf8'));
const RISK = JSON.parse(readFileSync(join(HERE, 'core', 'risk-paths.json'), 'utf8'));
const GEARS = GATES_CFG.gears;
const MODEL_IDS = Object.keys(MODELS);
const DS = 'deepseek-v4.1-flash';

const GEAR_ALLOWED_MODELS = {
  turbo: ['deepseek-v4.1-flash', 'kimi-k3.1-pro', 'glm-5.3', 'qwen-3.8-max', 'doubao-seed-2.1'],
  standard: ['deepseek-v4.1-flash', 'glm-5.3', 'qwen-3.8-max', 'doubao-seed-2.1'],
  economy: ['deepseek-v4.1-flash'],
};
const CHAT_MODELS = new Set(['kimi-k3.1-pro', 'glm-5.3', 'qwen-3.8-max', 'doubao-seed-2.1']);

const GEAR_INDEX = {
  direct: { label: '直连', cost: 1.0, time: 1.0 },
  turbo: { label: '极速', cost: 1.7, time: 0.55 },
  standard: { label: '标准', cost: 1.2, time: 0.75 },
  economy: { label: '经济', cost: 0.65, time: 2.0 },
};
const GEAR_ALIAS = {
  direct: 'direct', ds: 'direct', off: 'direct',
  turbo: 'turbo', fast: 'turbo', 极速: 'turbo',
  standard: 'standard', balanced: 'standard', 标准: 'standard',
  economy: 'economy', cheap: 'economy', 经济: 'economy',
};
const DIRECT_POLICY = {
  review: 'none', reviewScope: null, race: false, retries: 2, maxWorkers: 1,
  allowStrongModel: false, cache: 'on', fastPath: false,
  selfBudget: { attempts: 3, minutes: 8 },
};
const VALID_GEARS = new Set(['direct', 'turbo', 'standard', 'economy']);
const TOKEN = randomBytes(24).toString('hex');
const STARTED_AT = Date.now();

/* ───────────────────────── 小工具 ───────────────────────── */

function log(...args) {
  const line = `[${new Date().toISOString()}] ${args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}\n`;
  try { appendFileSync(FILES.log, line); } catch { /* 日志失败不影响主流程 */ }
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  if (x.length !== y.length) return false;
  try { return timingSafeEqual(x, y); } catch { return false; }
}

function readJson(path, fallback) {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return fallback; }
}

function writeJsonAtomic(path, value, mode = 0o600) {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(value, null, 2));
  try { chmodSync(tmp, mode); } catch { /* Windows 上可能不支持 */ }
  renameSync(tmp, path);
}

function sendJson(res, status, value, extraHeaders = {}) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...extraHeaders,
  });
  res.end(body);
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function clampText(v, max = 20000) {
  return String(v == null ? '' : v).slice(0, max);
}

function clampList(v, maxItems, maxLen = 500) {
  if (!Array.isArray(v)) return [];
  return v.slice(0, maxItems).map((x) => clampText(x, maxLen)).filter(Boolean);
}

function normalizeGear(value, fallback = 'standard') {
  const k = String(value || '').toLowerCase();
  return GEAR_ALIAS[k] || (VALID_GEARS.has(k) ? k : fallback);
}

/* ───────────────────────── 设置 ───────────────────────── */

const DEFAULT_SETTINGS = {
  version: 1,
  defaultGear: 'direct',
  keys: Object.fromEntries(MODEL_IDS.map((id) => [id, ''])),
  endpoints: {},
  providers: {},
  credentials: {},
  updatedAt: null,
};

function loadSettings() {
  const raw = readJson(FILES.settings, {}) || {};
  return {
    ...DEFAULT_SETTINGS,
    ...raw,
    keys: { ...DEFAULT_SETTINGS.keys, ...(raw.keys || {}) },
    endpoints: { ...(raw.endpoints || {}) },
    providers: { ...(raw.providers || {}) },
    credentials: { ...(raw.credentials || {}) },
    defaultGear: VALID_GEARS.has(raw.defaultGear) ? raw.defaultGear : 'standard',
  };
}

let settings = loadSettings();

const contextCache = new Map();
function prepareContext(text) {
  const value = String(text || '').trim();
  if (!value) return { text: '', key: null, hit: false };
  const key = createHash('sha256').update(value).digest('hex').slice(0, 24);
  const prev = contextCache.get(key);
  if (prev) {
    prev.hits += 1;
    prev.lastUsed = Date.now();
    contextCache.delete(key);
    contextCache.set(key, prev);
    return { text: prev.text, key, hit: true };
  }
  contextCache.set(key, { text: value, hits: 0, lastUsed: Date.now(), createdAt: Date.now() });
  while (contextCache.size > 40) {
    const oldest = contextCache.keys().next().value;
    contextCache.delete(oldest);
  }
  return { text: value, key, hit: false };
}

function saveSettings(next) {
  settings = { ...settings, ...next, updatedAt: Date.now() };
  writeJsonAtomic(FILES.settings, settings);
}

function maskKey(key) {
  const s = String(key || '');
  if (!s) return '';
  if (s.length <= 8) return '••••••';
  return `${s.slice(0, 4)}••••••${s.slice(-4)}`;
}

function sparkCredentialsComplete() {
  const c = (settings.credentials && settings.credentials['spark-x2.6']) || {};
  return Boolean(c.appid && c.apikey && c.apisecret);
}

function sparkCredentials() {
  const c = (settings.credentials && settings.credentials['spark-x2.6']) || {};
  return {
    appid: c.appid || '',
    apikey: c.apikey || settings.keys['spark-x2.6'] || '',
    apisecret: c.apisecret || '',
  };
}

function hasOtherModels() {
  return MODEL_IDS.some((id) => {
    if (id === DS) return false;
    if (id === 'spark-x2.6') return sparkCredentialsComplete();
    if (id === 'minimax-h3') return Boolean(settings.keys[id]);
    return Boolean(settings.keys[id]);
  });
}

function dispatchTarget(owner) {
  if (!owner) return null;
  if (owner === DS) return { provider: 'deepseek-account', model: 'deepseek-flash' };
  const p = settings.providers && settings.providers[owner];
  if (p && p.provider && p.model) return { provider: String(p.provider), model: String(p.model) };
  return null;
}

function isModelAvailable(id) {
  if (!id) return false;
  if (id === DS) return true; // DSH 自带 DeepSeek 账号通道，不依赖本插件的 key
  if (id === 'minimax-h3') return Boolean(settings.keys[id]); // 外接生成位：MiniMax 图片
  if (id === 'spark-x2.6') return sparkCredentialsComplete();
  return Boolean(settings.keys[id]);
}

function effectiveDefaultGear() {
  // 没有接入任何别的大模型时，默认直连；接入后再按用户设置走多模型。
  if (!hasOtherModels()) return 'direct';
  return VALID_GEARS.has(settings.defaultGear) ? settings.defaultGear : 'standard';
}

function settingsPublic() {
  return {
    defaultGear: settings.defaultGear,
    effectiveDefaultGear: effectiveDefaultGear(),
    hasOtherModels: hasOtherModels(),
    updatedAt: settings.updatedAt,
    keys: Object.fromEntries(MODEL_IDS.map((id) => [id, {
      masked: maskKey(settings.keys[id]),
      configured: id === DS ? true : id === 'spark-x2.6' ? sparkCredentialsComplete() : Boolean(settings.keys[id]),
      builtin: id === DS,
    }])),
    endpoints: Object.fromEntries(MODEL_IDS.map((id) => [id, settings.endpoints[id] || defaultEndpoint(id) || ''])),
    providers: settings.providers || {},
    credentials: Object.fromEntries(MODEL_IDS.map((id) => {
      const c = (settings.credentials && settings.credentials[id]) || {};
      return [id, {
        appid: c.appid || '',
        apikeyMasked: maskKey(c.apikey),
        apisecretMasked: maskKey(c.apisecret),
        configured: Boolean(c.appid && c.apikey && c.apisecret),
      }];
    })),
  };
}

function defaultEndpoint(id) {
  switch (id) {
    case 'deepseek-v4.1-flash': return 'https://api.deepseek.com/models';
    case 'kimi-k3.1-pro': return 'https://api.moonshot.cn/v1/models';
    case 'glm-5.3': return 'https://open.bigmodel.cn/api/paas/v4/models';
    case 'qwen-3.8-max': return 'https://dashscope.aliyuncs.com/compatible-mode/v1/models';
    case 'doubao-seed-2.1': return 'https://ark.cn-beijing.volces.com/api/v3/models';
    default: return '';
  }
}

/* ───────────────────────── 会话与任务状态 ───────────────────────── */

const sessions = new Map();
let globalMode = (settings.mode === 'semi' || settings.mode === 'auto') ? settings.mode : 'manual';
const PIPELINE_WORKFLOW = {
  manual: null,
  semi: [
    '1 需求：自己分析，写出可验收的需求',
    '2 方案：自己写步骤与批次，产出后用 mmr_ask 发到调度器栏等用户拍板（不要用对话提问）',
    '3 实现：自己写文件/改代码；需要多家模型并行时才用 mmr_execute',
    '4 审查：调 GLM（mmr_chat modelId=glm-5.3）做质量门禁，拿到 pass/fail',
    '5 改进：GLM 审查出的问题先用 mmr_ask 拍板；同意才改，最多两轮；不同意就收尾',
    '6 媒体：需要图片/语音时用 mmr_image / mmr_tts',
    '7 打包：自己用 shell 装依赖、构建、出安装包；静默安装前必须问用户',
  ],
  auto: [
    '1 需求：自己分析，写出可验收的需求',
    '2 方案：自己写步骤与批次，不停下来等拍板',
    '3 实现：自己写文件/改代码；需要多家模型并行时才用 mmr_execute',
    '4 审查：调 GLM 做质量门禁，拿到 pass/fail',
    '5 改进：按问题自己改，最多两轮',
    '6 媒体：需要图片/语音时用 mmr_image / mmr_tts',
    '7 打包：自己用 shell 装依赖、构建、出安装包；静默安装前必须问用户',
  ],
};
const tasks = new Map();
const decisions = [];
const calls = [];
const CALLS_FILE = join(DATA_DIR, 'calls.jsonl');

function recordCall(entry) {
  const row = { ts: new Date().toISOString(), ...entry };
  calls.push(row);
  if (calls.length > 1000) calls.shift();
  try {
    appendFileSync(CALLS_FILE, JSON.stringify(row) + '\n', 'utf8');
  } catch { /* logging must never break a call */ }
  try {
    if (['chat', 'execute', 'fanout', 'review'].includes(entry.kind)) {
      broadcast('call', {
        sessionId: entry.sessionId || '',
        modelId: entry.modelId || '',
        kind: entry.kind,
        ok: entry.ok !== false,
        ms: Number(entry.durationMs) || 0,
        prompt: Number(entry.prompt) || 0,
        completion: Number(entry.completion) || 0,
        error: entry.error ? String(entry.error).slice(0, 160) : '',
      });
    }
  } catch { /* 事件推送失败不影响调用 */ }
}

function usageOf(result) {
  const u = result && result.usage ? result.usage : {};
  return {
    prompt: Number(u.prompt_tokens) || 0,
    completion: Number(u.completion_tokens) || 0,
    total: Number(u.total_tokens) || 0,
  };
}

function recentModelSpeed(sessionId, modelId) {
  const rows = calls
    .filter((c) => c && c.sessionId === sessionId && c.modelId === modelId && c.ok
      && Number(c.completion) > 0 && Number(c.durationMs) > 0
      && ['chat', 'execute', 'fanout'].includes(c.kind))
    .slice(-3);
  if (!rows.length) return 0;
  const tokens = rows.reduce((n, c) => n + Number(c.completion || 0), 0);
  const ms = rows.reduce((n, c) => n + Number(c.durationMs || 0), 0);
  return ms > 0 ? (tokens / ms) * 1000 : 0;
}

function totalSpeedOf(session) {
  let total = Number(session.tokPerSec) || 0;
  for (const value of Object.values(session.liveSpeeds || {})) total += Number(value) || 0;
  for (const modelId of Object.keys(session.activeModels || {})) {
    total += recentModelSpeed(session.id, modelId);
  }
  return Math.round(total * 10) / 10;
}

function liveDelta(session, modelId) {
  let chars = 0;
  let lastAt = 0;
  let lastElapsed = 0;
  return ({ content, reasoning, elapsedMs }) => {
    chars += String(content || '').length + String(reasoning || '').length;
    if (!elapsedMs || elapsedMs - lastElapsed < 250) return;
    lastElapsed = elapsedMs;
    const rate = (chars / 4) / (elapsedMs / 1000);
    session.liveSpeeds[modelId] = Math.round(rate * 10) / 10;
    const now = Date.now();
    if (now - lastAt >= 250) {
      lastAt = now;
      broadcast('state', statePayload(session.id));
    }
  };
}
const sseClients = new Set();
const leases = new Map();
let taskSeq = 0;
let lastLeaseAt = 0;

/** 从 JSONL 尾部恢复最近的任务与决策，保证内核重启后控制台仍能看到历史。 */
function loadHistory() {
  try {
    if (existsSync(FILES.tasks)) {
      const lines = readFileSync(FILES.tasks, 'utf8').trim().split(/\r?\n/).slice(-300);
      for (const line of lines) {
        try {
          const rec = JSON.parse(line);
          if (rec && rec.id) tasks.set(rec.id, rec);
        } catch { /* 跳过损坏行 */ }
      }
    }
    if (existsSync(FILES.decisions)) {
      const lines = readFileSync(FILES.decisions, 'utf8').trim().split(/\r?\n/).slice(-500);
      for (const line of lines) {
        try {
          const rec = JSON.parse(line);
          if (rec && rec.id) decisions.push(rec);
        } catch { /* 跳过损坏行 */ }
      }
    }
  } catch (e) {
    log('load history failed', String(e?.message || e));
  }
}

function sessionOf(id) {
  const key = String(id || 'anonymous');
  if (!sessions.has(key)) {
    sessions.set(key, {
      id: key,
      gear: normalizeGear(effectiveDefaultGear(), 'direct'),
      mode: globalMode,
      pipeline: null,
      busy: false,
      tokPerSec: 0,
      mainModel: DS,
      workers: 0,
      activeModels: {},
      liveSpeeds: {},
      transition: 'idle',
      warmup: {},
      asyncJobs: {},
      controllers: new Set(),
      consecutiveFailures: 0,
      lastOutcome: null,
      updatedAt: Date.now(),
      lastDecision: null,
    });
  }
  const s = sessions.get(key);
  // 没有接入其他模型时，任何会话都不允许停在多模型档位。
  if (!hasOtherModels() && s.gear !== 'direct') {
    s.gear = 'direct';
    s.mainModel = DS;
  }
  return s;
}

function trackController(s, controller) {
  s.controllers.add(controller);
  return () => { s.controllers.delete(controller); };
}

function beginWorker(s, modelId) {
  const first = s.workers === 0;
  s.workers += 1;
  s.activeModels[modelId] = (s.activeModels[modelId] || 0) + 1;
  if (first) s.mainModel = modelId;
  s.updatedAt = Date.now();
}

function endWorker(s, modelId) {
  s.workers = Math.max(0, s.workers - 1);
  if (s.activeModels[modelId]) {
    s.activeModels[modelId] -= 1;
    if (!s.activeModels[modelId]) {
      delete s.activeModels[modelId];
      delete s.liveSpeeds[modelId];
    }
  }
  if (s.workers === 0) {
    s.mainModel = DS;
    s.activeModels = {};
  } else if (s.mainModel === modelId && !s.activeModels[modelId]) {
    s.mainModel = Object.keys(s.activeModels)[0] || DS;
  }
  s.updatedAt = Date.now();
}

async function warmupGear(s, gear) {
  const models = gear === 'turbo'
    ? ['kimi-k3.1-pro', 'glm-5.3', 'qwen-3.8-max', 'doubao-seed-2.1']
    : gear === 'standard'
      ? ['glm-5.3', 'qwen-3.8-max', 'doubao-seed-2.1']
      : [];
  s.warmup = {};
  for (const m of models) s.warmup[m] = settings.keys[m] ? 'warming' : 'off';
  broadcast('state', statePayload(s.id));
  await Promise.allSettled(models.map(async (m) => {
    if (!settings.keys[m]) return;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    const started = Date.now();
    try {
      const result = await chatOnce(m, 'Reply with exactly: OK', settings.keys[m], settings.endpoints[m] || '', {
        maxTokens: 256,
        context: '',
        signal: ctrl.signal,
      });
      s.warmup[m] = 'ready';
      recordCall({ sessionId: s.id, modelId: m, kind: 'warmup', ok: true, durationMs: Date.now() - started, ...usageOf(result) });
    } catch (e) {
      s.warmup[m] = 'error';
      recordCall({ sessionId: s.id, modelId: m, kind: 'warmup', ok: false, durationMs: Date.now() - started, error: String(e?.message || e) });
    } finally {
      clearTimeout(timer);
    }
    broadcast('state', statePayload(s.id));
  }));
}

function mainModelLabel(id) {
  const m = MODELS[id];
  return m ? (m.label || m.short || id) : (id || DS);
}

function modelList() {
  return MODEL_IDS.map((id) => {
    const m = MODELS[id];
    return {
      id,
      label: m.label || id,
      short: m.short || id,
      vendor: m.vendor,
      role: m.role,
      core: m.core !== false,
      external: Boolean(m.external),
      can: m.can || [],
      cannot: m.cannot || [],
      configured: id === DS ? true : id === 'spark-x2.6' ? sparkCredentialsComplete() : Boolean(settings.keys[id]),
      builtin: id === DS,
    };
  });
}

function gearList() {
  const list = [{
    id: 'direct',
    label: '直连',
    description: '关闭多模型路由，使用当前选中的模型；硬闸门仍会拦截多模态/安全类任务',
    maxWorkers: 1,
    race: false,
    review: 'none',
    cache: 'on',
    costIndex: GEAR_INDEX.direct.cost,
    timeIndex: GEAR_INDEX.direct.time,
  }];
  for (const [id, g] of Object.entries(GEARS)) {
    list.push({
      id,
      label: g.label || id,
      description: '',
      maxWorkers: g.maxWorkers,
      race: Boolean(g.race),
      review: g.review,
      cache: g.cache,
      costIndex: GEAR_INDEX[id]?.cost ?? null,
      timeIndex: GEAR_INDEX[id]?.time ?? null,
    });
  }
  return list;
}

function compactDecision(d) {
  return {
    id: d.id, ts: d.ts, goal: d.goal, gear: d.gear, gearLabel: d.gearLabel,
    action: d.action, owner: d.owner, ownerLabel: d.ownerLabel,
    ownerShort: d.ownerShort,
    reviewBy: d.reviewBy, reviewForced: d.reviewForced,
    matchedGates: d.matchedGates, blocked: d.blocked,
    highRisk: d.highRisk, durationMs: d.durationMs,
    costIndex: d.costIndex, timeIndex: d.timeIndex,
    unhandled: d.unhandled, directSuppressed: d.directSuppressed,
    needsConfig: Boolean(d.needsConfig),
  };
}

function uiStatePayload(sessionId) {
  const s = sessionOf(sessionId);
  return {
    ok: true,
    version: VERSION,
    sessionId: s.id,
    gear: s.gear,
    gearLabel: GEAR_INDEX[s.gear]?.label || s.gear,
    direct: s.gear === 'direct',
    busy: s.busy,
    tokPerSec: Math.round(s.tokPerSec * 10) / 10,
    totalTokPerSec: totalSpeedOf(s),
    mainModel: s.mainModel,
    mainModelLabel: mainModelLabel(s.mainModel),
    workers: s.workers,
    activeModels: s.activeModels,
    asyncJobs: s.asyncJobs,
    dsBusy: Object.values(s.asyncJobs || {}).some((j) => j && j.status === 'running' && Array.isArray(j.selfTasks) && j.selfTasks.length > 0),
    transition: s.transition,
    warmup: s.warmup,
    cacheMode: (s.gear === 'direct' ? DIRECT_POLICY : (GEARS[s.gear] || GEARS.standard)).cache,
    maxWorkers: (s.gear === 'direct' ? DIRECT_POLICY : (GEARS[s.gear] || GEARS.standard)).maxWorkers,
    raceMode: (s.gear === 'direct' ? DIRECT_POLICY : (GEARS[s.gear] || GEARS.standard)).race,
    reviewMode: (s.gear === 'direct' ? DIRECT_POLICY : (GEARS[s.gear] || GEARS.standard)).review,
    lastDecision: s.lastDecision,
    lastOutcome: s.lastOutcome,
    hasOtherModels: hasOtherModels(),
    effectiveDefaultGear: effectiveDefaultGear(),
    outputLimits: outputLimitInfo(),
    consoleUrl: consoleUrl(),
  };
}

function statePayload(sessionId) {
  const s = sessionOf(sessionId);
  return {
    ok: true,
    version: VERSION,
    pid: process.pid,
    port: server.address()?.port || null,
    startedAt: STARTED_AT,
    uptimeMs: Date.now() - STARTED_AT,
    consoleUrl: consoleUrl(),
    dataDir: DATA_DIR,
    decisionCount: decisions.length,
    sessionId: s.id,
    gear: s.gear,
    gearLabel: GEAR_INDEX[s.gear]?.label || s.gear,
    direct: s.gear === 'direct',
    busy: s.busy,
    tokPerSec: Math.round(s.tokPerSec * 10) / 10,
    totalTokPerSec: totalSpeedOf(s),
    mainModel: s.mainModel,
    mainModelLabel: mainModelLabel(s.mainModel),
    workers: s.workers,
    activeModels: s.activeModels,
    asyncJobs: s.asyncJobs,
    dsBusy: Object.values(s.asyncJobs || {}).some((j) => j && j.status === 'running' && Array.isArray(j.selfTasks) && j.selfTasks.length > 0),
    transition: s.transition,
    warmup: s.warmup,
    cacheMode: (s.gear === 'direct' ? DIRECT_POLICY : (GEARS[s.gear] || GEARS.standard)).cache,
    maxWorkers: (s.gear === 'direct' ? DIRECT_POLICY : (GEARS[s.gear] || GEARS.standard)).maxWorkers,
    raceMode: (s.gear === 'direct' ? DIRECT_POLICY : (GEARS[s.gear] || GEARS.standard)).race,
    reviewMode: (s.gear === 'direct' ? DIRECT_POLICY : (GEARS[s.gear] || GEARS.standard)).review,
    lastDecision: s.lastDecision,
    lastOutcome: s.lastOutcome,
    mode: s.mode || 'manual',
    workflow: PIPELINE_WORKFLOW[s.mode || 'manual'] || null,
    pipeline: s.pipeline
      ? { runId: s.pipeline.runId, stage: s.pipeline.stage, label: s.pipeline.label, status: s.pipeline.status, startedAt: s.pipeline.startedAt, root: s.pipeline.root, checkpoint: s.pipeline.checkpoint || null }
      : null,
    recentDecisions: decisions.slice(-8).reverse().map(compactDecision),
    models: modelList(),
    gears: gearList(),
    outputLimits: outputLimitInfo(),
    settings: settingsPublic(),
  };
}

function broadcast(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) {
    try { res.write(payload); } catch { /* 单个客户端断开不影响其他 */ }
  }
}

/* ───────────────────────── 任务包 ───────────────────────── */

function defaultAcceptance(task) {
  const out = [];
  if (task.paths.length) out.push('改动文件与任务包一致，且只写 owner 目录');
  out.push('可执行的验收命令/步骤全部通过');
  out.push('交付物路径、变更摘要、未决问题写清');
  return out;
}

function buildTaskPackage(task, decision, gearId) {
  const budget = gearId === 'economy' ? 8000 : gearId === 'turbo' ? 10000 : 12000;
  const acceptance = task.acceptance.length ? task.acceptance : defaultAcceptance(task);
  return {
    task_id: task.id,
    goal: task.goal,
    owner: decision.owner || (decision.action === 'external_required' ? 'external' : null),
    context_files: task.context_files.length ? task.context_files : task.paths,
    contract_ref: task.contract_ref || null,
    constraints: task.constraints.length ? task.constraints : ['不得修改 contract/', '只写 owner 负责的目录', '跨目录改动必须走评审'],
    acceptance,
    acceptance_missing: task.acceptance.length === 0,
    output_format: task.output_format || 'unified_diff',
    token_budget: budget,
    inputs: task.context_files.length ? task.context_files : task.paths,
    outputs: task.outputs,
    depends_on: task.depends_on,
    self_attempt_budget: decision.policy?.selfBudget || null,
  };
}

function routeDirect(task) {
  const guarded = route(task, 'standard');
  if (guarded.action === 'external_required' || guarded.action === 'manual_review' || guarded.action === 'config_error') {
    return { ...guarded, gear: 'direct', gearLabel: '直连', directSuppressed: true };
  }
  if (guarded.action !== 'unhandled' && guarded.action !== 'direct' && guarded.owner !== DS) {
    return {
      ...guarded,
      gear: 'direct',
      gearLabel: '直连',
      directSuppressed: true,
      reason: `直连模式仍受硬闸门约束：${guarded.reason || '该任务需要 DS 不具备的能力'}`,
      warnings: ['硬闸门优先于直连开关；如要单模型执行，请拆掉多模态/安全相关部分。'],
    };
  }
  return {
    taskId: task.id,
    gear: 'direct',
    gearLabel: '直连',
    action: 'direct',
    owner: DS,
    ownerLabel: mainModelLabel(DS),
    ownerShort: MODELS[DS]?.short || 'DS',
    reviewBy: guarded.reviewBy,
    reviewForced: Boolean(guarded.reviewForced),
    highRisk: guarded.highRisk,
    blocked: [],
    matchedGates: guarded.matchedGates,
    reasons: ['用户选择直连：关闭多模型路由，单模型执行'],
    unhandled: false,
    selfAllowed: true,
    escalation: [],
    policy: { ...DIRECT_POLICY },
    reason: '关闭路由，单模型执行',
  };
}

function briefFor(task, decision, gearId, pkg) {
  const lines = [];
  lines.push(`【档位】${GEAR_INDEX[gearId]?.label || gearId}（${gearId}）`);
  lines.push(`【闸门结论】${decision.action}${decision.owner ? ` → ${mainModelLabel(decision.owner)} (${decision.owner})` : ''}`);
  if (decision.matchedGates?.length) lines.push(`【命中规则】${decision.matchedGates.join(', ')}`);
  if (decision.reviewBy) lines.push(`【必须评审】${mainModelLabel(decision.reviewBy)} (${decision.reviewBy})${decision.reviewForced ? ' · 强制，不可跳过' : ''}`);
  if (decision.blocked?.length) lines.push(`【禁用模型】${decision.blocked.join(', ')}`);
  if (decision.highRisk?.length) lines.push(`【高危路径】${decision.highRisk.map((h) => `${h.label}(${h.severity})`).join('、')}`);
  if (decision.reason) lines.push(`【结论说明】${decision.reason}`);
  if (decision.warnings?.length) lines.push(`【警告】${decision.warnings.join('；')}`);
  lines.push('【任务包】');
  lines.push(JSON.stringify(pkg, null, 2));
  lines.push('请按调度指令输出严格 JSON；子任务粒度必须细到每个 owner 和验收标准都可独立判定。');
  return lines.join('\n');
}

function makeTask(input) {
  taskSeq += 1;
  const src = input && typeof input === 'object' ? input : {};
  const attachments = Array.isArray(src.attachments)
    ? src.attachments.slice(0, 20).map((a) => ({
      name: clampText(a?.name || 'attachment', 200),
      mime: clampText(a?.mime || 'application/octet-stream', 120),
    }))
    : [];
  return {
    id: clampText(src.id, 80) || `T${Date.now().toString(36)}-${taskSeq}`,
    goal: clampText(src.goal || src.text || '未命名任务', 20000),
    attachments,
    tools: clampList(src.tools, 50, 120),
    paths: clampList(src.paths, 200, 1000),
    requires: clampList(src.requires, 30, 80),
    acceptance: clampList(src.acceptance, 30, 1000),
    context_files: clampList(src.context_files, 200, 1000),
    outputs: clampList(src.outputs, 200, 1000),
    depends_on: clampList(src.depends_on, 50, 80),
    constraints: clampList(src.constraints, 30, 500),
    contract_ref: clampText(src.contract_ref, 300) || null,
    output_format: clampText(src.output_format, 80) || 'unified_diff',
    text: clampText(src.goal || src.text || '', 20000),
  };
}

function markNeedsConfig(decision, reason) {
  decision.action = 'needs_config';
  decision.needsConfig = true;
  decision.reason = reason;
  if (!Array.isArray(decision.warnings)) decision.warnings = [];
  if (!decision.warnings.includes(reason)) decision.warnings.push(reason);
}

function planTask(input, gearValue, sessionId) {
  const task = makeTask(input);
  const gear = normalizeGear(gearValue, sessionOf(sessionId).gear);
  const started = Date.now();
  const decision = gear === 'direct' ? routeDirect(task) : route(task, gear);
  if (decision.owner) {
    decision.ownerLabel = decision.ownerLabel || mainModelLabel(decision.owner);
    decision.ownerShort = decision.ownerShort || MODELS[decision.owner]?.short || null;
  }
  if (decision.action === 'external_required') {
    markNeedsConfig(decision, '该任务需要外接生成位，但当前没有接入外接服务；请先在控制台完成外接配置，或把任务拆掉生成部分。');
  } else if (decision.owner && decision.owner !== DS && !isModelAvailable(decision.owner)) {
    markNeedsConfig(decision, `归属模型 ${mainModelLabel(decision.owner)} 尚未配置密钥/接入，无法派活；请到控制台设置，或改用直连（仅限该模型能做的任务）。`);
  }
  if (decision.reviewForced && decision.reviewBy && !isModelAvailable(decision.reviewBy)) {
    markNeedsConfig(decision, `强制评审模型 ${mainModelLabel(decision.reviewBy)} 尚未配置，安全/密钥类任务无法放行；请先配置该模型。`);
  }
  const pkg = buildTaskPackage(task, decision, gear);
  const durationMs = Math.max(0, Date.now() - started);
  const cost = GEAR_INDEX[gear]?.cost ?? 1;
  const time = GEAR_INDEX[gear]?.time ?? 1;

  const record = {
    id: task.id,
    sessionId,
    status: 'planned',
    attempts: 0,
    ts: Date.now(),
    goal: task.goal.slice(0, 200),
    gear,
    gearLabel: GEAR_INDEX[gear]?.label || gear,
    action: decision.action,
    owner: decision.owner,
    ownerLabel: decision.owner ? mainModelLabel(decision.owner) : null,
    ownerShort: decision.owner ? (MODELS[decision.owner]?.short || null) : null,
    reviewBy: decision.reviewBy,
    reviewForced: Boolean(decision.reviewForced),
    matchedGates: decision.matchedGates || [],
    blocked: decision.blocked || [],
    unhandled: Boolean(decision.unhandled),
    directSuppressed: Boolean(decision.directSuppressed),
    needsConfig: Boolean(decision.needsConfig),
    reason: decision.reason || '',
    highRisk: decision.highRisk || null,
    durationMs,
    costIndex: cost,
    timeIndex: time,
    acceptanceMissing: pkg.acceptance_missing,
    taskPackage: pkg,
    decision,
  };
  record.dispatchPrompt = buildDispatchPrompt(record, pkg);
  const target = dispatchTarget(record.owner);

  const s = sessionOf(sessionId);
  s.lastDecision = {
    id: record.id,
    ts: record.ts,
    action: record.action,
    owner: record.owner,
    ownerLabel: record.ownerLabel,
    ownerShort: record.ownerShort,
    gear: record.gear,
    gearLabel: record.gearLabel,
    matchedGates: record.matchedGates,
    reviewBy: record.reviewBy,
    unhandled: record.unhandled,
    needsConfig: record.needsConfig,
    reason: record.reason,
  };
  if (decision.owner && decision.owner !== 'external') {
    // 运行条的主控模型固定显示，不随单次路由的 owner 跳动；
    // owner 体现在决策卡与日志里，并发 worker 数由执行层回传。
    s.mainModel = DS;
  }
  s.updatedAt = Date.now();

  tasks.set(record.id, record);
  decisions.push(record);
  while (decisions.length > 500) decisions.shift();
  try { appendFileSync(FILES.tasks, `${JSON.stringify(record)}\n`); } catch { /* 记录失败不阻塞 */ }
  try { appendFileSync(FILES.decisions, `${JSON.stringify(record)}\n`); } catch { /* 记录失败不阻塞 */ }

  broadcast('decision', record);
  broadcast('state', statePayload(sessionId));

  return {
    ok: true,
    version: VERSION,
    sessionId: s.id,
    gear,
    gearLabel: GEAR_INDEX[gear]?.label || gear,
    direct: gear === 'direct',
    needsConfig: Boolean(decision.needsConfig),
    owner: record.owner,
    ownerLabel: record.ownerLabel,
    ownerShort: record.ownerShort,
    routing: decision,
    taskPackage: pkg,
    prompt: briefFor(task, decision, gear, pkg),
    dispatch: {
      taskId: record.id,
      owner: record.owner,
      ownerLabel: record.ownerLabel,
      provider: target ? target.provider : null,
      model: target ? target.model : null,
      available: Boolean(target),
      prompt: record.dispatchPrompt,
      note: '执行模型用 subagent 工具按 owner 派发；完成后调用 mmr_report 上报 taskId/status。',
    },
    consoleUrl: consoleUrl(),
    cost: { index: cost, timeIndex: time, note: '相对仅用 DeepSeek 的倍数，按方案文档第九节' },
  };
}

function buildDispatchPrompt(record, pkg) {
  return [
    '【多模型调度任务】',
    `task_id: ${record.id}`,
    `goal: ${record.goal}`,
    `owner: ${record.owner || '未定'}`,
    `review_by: ${record.reviewBy || '无'}`,
    '',
    '请严格按下面的任务包执行，只交付任务包要求的内容，不要自行改派，不要跳过验收标准。',
    '',
    JSON.stringify(pkg, null, 2),
    '',
    '验收标准：',
    ...(Array.isArray(pkg.acceptance) && pkg.acceptance.length
      ? pkg.acceptance.map((a, i) => `${i + 1}. ${a}`)
      : ['（无，执行前先补验收标准）']),
    '',
    `完成后由主控调用 mmr_report，taskId=${record.id}，status=success 或 failed。`,
  ].join('\n');
}

function reportOutcome(body) {
  const rec = tasks.get(String(body.taskId || ''));
  if (!rec) return { ok: false, error: '任务不存在或已被清理' };
  const s = sessionOf(rec.sessionId);
  const now = Date.now();
  const status = body.status === 'success' ? 'success' : 'failed';

  if (status === 'success') {
    rec.status = 'success';
    rec.updatedAt = now;
    s.consecutiveFailures = 0;
    s.lastOutcome = {
      taskId: rec.id, status, action: 'success', owner: rec.owner,
      ownerLabel: rec.owner ? mainModelLabel(rec.owner) : null,
      attempts: rec.attempts || 0, reason: '执行成功', ts: now,
    };
    broadcast('outcome', s.lastOutcome);
    broadcast('state', statePayload(s.id));
    return { ok: true, status, action: 'success', taskId: rec.id, attempts: rec.attempts || 0 };
  }

  rec.attempts = (rec.attempts || 0) + 1;
  rec.status = 'failed';
  rec.lastError = String(body.error || '').slice(0, 300);
  rec.updatedAt = now;
  s.consecutiveFailures = (s.consecutiveFailures || 0) + 1;

  let action = 'retry';
  let owner = rec.owner;
  let reason = '失败 1 次：同档重试';
  if (s.consecutiveFailures >= 3) {
    action = 'fallback_direct';
    owner = DS;
    s.gear = 'direct';
    s.mainModel = DS;
    reason = '连续 3 次失败：已切回直连';
  } else if (rec.attempts >= 2) {
    action = 'escalate';
    owner = 'kimi-k3.1-pro';
    reason = '失败 2 次：升级 Kimi 重做该子任务';
  }

  rec.status = action === 'fallback_direct' ? 'fallback_direct' : 'failed';
  const ownerAvailable = owner === DS || isModelAvailable(owner);
  s.lastOutcome = {
    taskId: rec.id, status, action, owner, ownerLabel: owner ? mainModelLabel(owner) : null,
    ownerAvailable, attempts: rec.attempts, reason, ts: now,
  };
  broadcast('outcome', s.lastOutcome);
  broadcast('state', statePayload(s.id));

  return {
    ok: true,
    status: 'failed',
    action,
    owner,
    ownerLabel: owner ? mainModelLabel(owner) : null,
    ownerAvailable,
    attempts: rec.attempts,
    reason,
    taskId: rec.id,
    dispatchPrompt: action === 'escalate'
      ? buildDispatchPrompt({ ...rec, owner }, { ...rec.taskPackage, owner })
      : null,
  };
}

/* ───────────────────────── HTTP 服务 ───────────────────────── */

let server;
let closing = false;
let port = 0;

function consoleUrl() {
  return `http://127.0.0.1:${port}/console?token=${TOKEN}`;
}

function allowedOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true; // 非浏览器（宿主代理 / curl）
  return origin === `http://127.0.0.1:${port}` || origin === `http://localhost:${port}`;
}

function authorized(req, url) {
  if (!allowedOrigin(req)) return false;
  const auth = String(req.headers.authorization || '');
  if (auth === `Bearer ${TOKEN}`) return true;
  if (safeEqual(parseCookies(req.headers.cookie).mmr_token, TOKEN)) return true;
  return safeEqual(url.searchParams.get('token'), TOKEN);
}

async function readBody(req, limit = 2 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error('request body too large');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function serveConsole(req, res, url) {
  const queryToken = url.searchParams.get('token');
  if (queryToken && safeEqual(queryToken, TOKEN)) {
    res.writeHead(302, {
      location: '/console',
      'set-cookie': `mmr_token=${TOKEN}; HttpOnly; SameSite=Strict; Path=/; Max-Age=86400`,
      'cache-control': 'no-store',
    });
    res.end();
    return;
  }
  if (!authorized(req, url)) {
    sendJson(res, 401, { ok: false, error: '需要有效 token 才能打开控制台' });
    return;
  }
  const html = readFileSync(join(HERE, 'console.html'), 'utf8');
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'x-frame-options': 'DENY',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'content-security-policy': [
      "default-src 'self'",
      "style-src 'self' 'unsafe-inline'",
      "script-src 'self' 'unsafe-inline'",
      "connect-src 'self'",
      "img-src 'self' data:",
      "frame-ancestors 'none'",
      "base-uri 'none'",
      "form-action 'self'",
    ].join('; '),
  });
  res.end(html);
}

function handleSse(req, res, url) {
  if (!authorized(req, url)) {
    sendJson(res, 401, { ok: false, error: 'unauthorized' });
    return;
  }
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  res.write(': connected\n\n');
  sseClients.add(res);
  const sessionId = url.searchParams.get('session') || 'anonymous';
  res.write(`event: state\ndata: ${JSON.stringify(statePayload(sessionId))}\n\n`);
  const timer = setInterval(() => {
    try { res.write(': ping\n\n'); } catch { /* ignore */ }
  }, 15000);
  req.on('close', () => {
    clearInterval(timer);
    sseClients.delete(res);
  });
}

async function apiTestKey(body) {
  const modelId = String(body.modelId || '');
  const m = MODELS[modelId];
  if (!m) return { ok: false, error: 'unknown model' };
  const key = String(settings.keys[modelId] || '').trim();
  const cred = (settings.credentials && settings.credentials[modelId]) || {};
  if (modelId === 'spark-x2.6') {
    if (!cred.appid || !cred.apikey || !cred.apisecret) {
      return { ok: false, configured: false, error: '请填写 APPID、APIKey、APISecret 三项' };
    }
    const started = Date.now();
    const probe = join(DATA_DIR, 'tts', 'probe.mp3');
    try {
      const r = await synthesizeToFile('测', sparkCredentials(), probe, 'xiaoyan');
      return {
        ok: true,
        configured: true,
        status: 200,
        latencyMs: Date.now() - started,
        bytes: r.bytes,
        engine: 'xfyun-tts',
      };
    } catch (e) {
      return { ok: false, configured: true, latencyMs: Date.now() - started, error: String(e?.message || e) };
    } finally {
      try { rmSync(probe, { force: true }); } catch { /* ignore */ }
    }
  }
  if (!key) return { ok: false, configured: false, error: '尚未配置密钥' };
  const endpoint = String(settings.endpoints[modelId] || defaultEndpoint(modelId) || '').trim();
  if (!endpoint) {
    return {
      ok: false,
      configured: true,
      error: modelId === 'spark-x2.6'
        ? '未填写可用端点。讯飞语音接口使用 APPID/APIKey/APISecret 三元组，单个 API Key 不够；请填写兼容端点，或使用支持三元组的讯飞适配器'
        : '该模型没有可探测的兼容端点',
    };
  }
  const started = Date.now();
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    const resp = await fetch(endpoint, {
      method: 'GET',
      headers: { authorization: `Bearer ${key}`, accept: 'application/json' },
      signal: controller.signal,
    });
    clearTimeout(timer);
    return {
      ok: resp.ok,
      configured: true,
      status: resp.status,
      latencyMs: Date.now() - started,
      error: resp.ok ? null : `HTTP ${resp.status}`,
    };
  } catch (e) {
    return {
      ok: false,
      configured: true,
      latencyMs: Date.now() - started,
      error: e?.name === 'AbortError' ? '连接超时（8 秒）' : String(e?.message || e),
    };
  }
}

async function creditsPayload() {
  const counts = {};
  const lastUsed = {};
  for (const d of decisions) {
    if (!d.owner) continue;
    counts[d.owner] = (counts[d.owner] || 0) + 1;
    if (!lastUsed[d.owner] || d.ts > lastUsed[d.owner]) lastUsed[d.owner] = d.ts;
  }
  const consoles = {
    [DS]: '',
    'kimi-k3.1-pro': 'https://platform.kimi.com/console/api-keys',
    'glm-5.3': 'https://bigmodel.cn/usercenter/proj-mgmt/apikeys',
    'qwen-3.8-max': 'https://bailian.console.aliyun.com/cn-beijing/model/settings/api-key',
    'doubao-seed-2.1': 'https://console.volcengine.com/ark/region:cn-beijing/overview',
    'spark-x2.6': 'https://console.xfyun.cn/',
    'minimax-h3': 'https://platform.minimaxi.com/',
  };
  const items = MODEL_IDS.map((id) => {
    const m = MODELS[id] || {};
    return {
      id,
      label: m.label || id,
      short: m.short || id,
      role: m.role || '',
      vendor: m.vendor || '',
      configured: isModelAvailable(id),
      keyMasked: maskKey(settings.keys[id]),
      endpoint: settings.endpoints[id] || defaultEndpoint(id) || '',
      calls: counts[id] || 0,
      lastUsed: lastUsed[id] || null,
      consoleUrl: consoles[id] || '',
      source: id === DS ? 'builtin' : 'console',
      note: '',
      balance: null,
    };
  });
  const kimi = items.find((x) => x.id === 'kimi-k3.1-pro');
  if (kimi && settings.keys['kimi-k3.1-pro']) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 8000);
      const resp = await fetch('https://api.moonshot.cn/v1/users/me/balance', {
        headers: { authorization: `Bearer ${settings.keys['kimi-k3.1-pro']}`, accept: 'application/json' },
        signal: ctrl.signal,
      });
      clearTimeout(timer);
      const data = await resp.json().catch(() => ({}));
      if (resp.ok && data?.data) {
        kimi.source = 'api';
        kimi.balance = {
          currency: 'CNY',
          available: Number(data.data.available_balance) || 0,
          cash: Number(data.data.cash_balance) || 0,
          voucher: Number(data.data.voucher_balance) || 0,
        };
      } else {
        kimi.note = data?.error?.message || data?.message || `余额查询失败：HTTP ${resp.status}`;
      }
    } catch (e) {
      kimi.note = `余额查询失败：${String(e?.message || e)}`;
    }
  }
  if (kimi && !kimi.balance && !kimi.note) kimi.note = '未配置 Key，无法查询余额';
  for (const item of items) {
    if (item.id === 'kimi-k3.1-pro') continue;
    if (item.id === DS) item.note = '本机 DSH 账号，插件查不到余额';
    else if (!item.configured) item.note = '未配置 Key';
    else if (item.id === 'spark-x2.6') item.note = '语音额度在讯飞控制台查看';
    else item.note = '模型 Key 查不到余额，请到控制台查看';
  }
  return { ok: true, items, updatedAt: Date.now() };
}

async function reviewResult(task, plan, result, context) {
  if (!settings.keys['glm-5.3']) {
    return { ok: false, skipped: true, error: 'GLM 未配置，跳过评审' };
  }
  const prompt = [
    '你是质量门禁。审查下面的执行结果是否满足验收标准。',
    `任务：${task.goal || ''}`,
    `验收：${(task.acceptance || []).join('；') || '按任务要求'}`,
    `执行结果：\n${String(result.content || '').slice(0, 6000)}`,
    '只输出一行 JSON：{"pass": true/false, "issues": ["..."]}',
  ].join('\n');
  try {
    const started = Date.now();
    const r = await chatOnce(
      'glm-5.3',
      prompt,
      settings.keys['glm-5.3'],
      settings.endpoints['glm-5.3'] || '',
      { context },
    );
    recordCall({ sessionId: 'review', modelId: 'glm-5.3', kind: 'review', ok: true, durationMs: Date.now() - started, ...usageOf(r) });
    const raw = String(r.content || '').trim().replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
    const m = raw.match(/\{[\s\S]*\}/);
    if (!m) return { ok: true, pass: null, issues: [], raw: raw.slice(0, 500), model: 'glm-5.3' };
    const parsed = JSON.parse(m[0]);
    return { ok: true, pass: Boolean(parsed.pass), issues: Array.isArray(parsed.issues) ? parsed.issues.slice(0, 8) : [], model: 'glm-5.3' };
  } catch (e) {
    recordCall({ sessionId: 'review', modelId: 'glm-5.3', kind: 'review', ok: false, error: String(e?.message || e) });
    return { ok: false, error: String(e?.message || e) };
  }
}

async function handle(req, res) {
  const url = new URL(req.url || '/', `http://127.0.0.1:${port}`);
  const path = url.pathname;

  if (path === '/health') {
    if (!authorized(req, url)) return sendJson(res, 401, { ok: false });
    return sendJson(res, 200, {
      ok: true, version: VERSION, pid: process.pid, port,
      uptimeMs: Date.now() - STARTED_AT, managed: MANAGED, leases: leases.size,
      dataDir: DATA_DIR,
    });
  }

  if (path === '/console') return serveConsole(req, res, url);
  if (path === '/events') return handleSse(req, res, url);

  if (req.method === 'POST' && (path === '/shutdown' || path === '/api/shutdown')) {
    if (!authorized(req, url)) return sendJson(res, 401, { ok: false, error: 'unauthorized' });
    sendJson(res, 200, { ok: true, shuttingDown: true });
    setTimeout(() => shutdown('http shutdown'), 50);
    return;
  }

  if (path.startsWith('/api/')) {
    if (!authorized(req, url)) return sendJson(res, 401, { ok: false, error: 'unauthorized' });
    try {
      if (req.method === 'GET' && path === '/api/state') {
        return sendJson(res, 200, statePayload(url.searchParams.get('session') || 'anonymous'));
      }
      if (req.method === 'GET' && path === '/api/ui-state') {
        return sendJson(res, 200, uiStatePayload(url.searchParams.get('session') || 'anonymous'));
      }
      if (req.method === 'GET' && path === '/api/models') {
        return sendJson(res, 200, { ok: true, models: modelList(), gears: gearList() });
      }
      if (req.method === 'GET' && path === '/api/calls') {
        const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit') || 100)));
        return sendJson(res, 200, { ok: true, calls: calls.slice(-limit) });
      }
      if (req.method === 'GET' && path === '/api/tasks') {
        const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit') || 30)));
        return sendJson(res, 200, {
          ok: true,
          tasks: [...tasks.values()].slice(-limit).reverse().map((t) => ({
            id: t.id, ts: t.ts, goal: t.goal, gear: t.gear, action: t.action,
            owner: t.owner, ownerLabel: t.ownerLabel, ownerShort: t.ownerShort, reviewBy: t.reviewBy,
            matchedGates: t.matchedGates, durationMs: t.durationMs,
            costIndex: t.costIndex, timeIndex: t.timeIndex,
          })),
        });
      }
      if (req.method === 'GET' && path === '/api/task') {
        const id = String(url.searchParams.get('id') || '');
        const record = tasks.get(id);
        if (!record) return sendJson(res, 404, { ok: false, error: 'task not found' });
        return sendJson(res, 200, { ok: true, task: record });
      }
      if (req.method === 'GET' && path === '/api/decisions') {
        const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit') || 100)));
        return sendJson(res, 200, {
          ok: true,
          decisions: [...decisions].slice(-limit).reverse().map(compactDecision),
        });
      }
      if (req.method === 'POST' && path === '/api/gear') {
        const body = await readBody(req);
        const sessionId = String(body.sessionId || 'anonymous');
        const s = sessionOf(sessionId);
        const gear = normalizeGear(body.gear, s.gear);
        if (s.transition !== 'idle') {
          return sendJson(res, 409, { ok: false, code: 'TRANSITIONING', error: `当前正在${s.transition === 'warming' ? '预热' : '停止'}模型，请稍后再切换档位` });
        }
        if (gear !== 'direct' && !hasOtherModels()) {
          return sendJson(res, 200, {
            ...statePayload(sessionId),
            ok: false,
            code: 'NO_MODELS',
            error: '还没有接入任何其他大模型，无法切换到多模型协作。请打开控制台 → 设置 → API Key 接入，配置至少一个模型后再切换；当前仍保持直连。',
          });
        }
        if (gear === s.gear && s.transition === 'idle') {
          return sendJson(res, 200, statePayload(sessionId));
        }
        if (gear === 'direct') {
          s.transition = 'stopping';
          broadcast('state', statePayload(sessionId));
          for (const ctrl of s.controllers) {
            try { ctrl.abort(); } catch { /* ignore */ }
          }
          const stopState = statePayload(sessionId);
          (async () => {
            const deadline = Date.now() + 15000;
            while (s.workers > 0 && Date.now() < deadline) {
              await new Promise((r) => setTimeout(r, 100));
            }
            s.gear = 'direct';
            s.mainModel = DS;
            s.activeModels = {};
            s.warmup = {};
            s.transition = 'idle';
            s.updatedAt = Date.now();
            broadcast('state', statePayload(sessionId));
          })().catch(() => {});
          return sendJson(res, 200, stopState);
        }
        s.gear = gear;
        s.transition = 'warming';
        s.updatedAt = Date.now();
        broadcast('state', statePayload(sessionId));
        const warmState = statePayload(sessionId);
        warmupGear(s, gear)
          .then(() => {
            if (s.gear === gear && s.transition === 'warming') {
              s.transition = 'idle';
              s.updatedAt = Date.now();
              broadcast('state', statePayload(sessionId));
            }
          })
          .catch(() => {
            if (s.gear === gear && s.transition === 'warming') {
              s.transition = 'idle';
              s.updatedAt = Date.now();
              broadcast('state', statePayload(sessionId));
            }
          });
        return sendJson(res, 200, warmState);
      }
      if (req.method === 'GET' && path === '/api/mode') {
        return sendJson(res, 200, { ok: true, mode: globalMode });
      }
      if (req.method === 'POST' && path === '/api/mode') {
        const body = await readBody(req);
        const sessionId = String(body.sessionId || 'anonymous');
        const s = sessionOf(sessionId);
        const mode = ['manual', 'semi', 'auto'].includes(body.mode) ? body.mode : 'manual';
        if (mode === 'manual' && s.pipeline && s.pipeline.status === 'running') {
          try { s.pipeline.ctrl.abort(); } catch { /* ignore */ }
          if (s.pipeline.askResolve) { try { s.pipeline.askResolve(false); } catch { /* ignore */ } }
        }
        s.mode = mode;
        globalMode = mode;
        saveSettings({ mode });
        if (mode === 'manual') { s.gear = 'direct'; s.mainModel = DS; s.pipeline = null; }
        s.updatedAt = Date.now();
        broadcast('state', statePayload(sessionId));
        return sendJson(res, 200, { ...statePayload(sessionId), ok: true, mode });
      }
      if (req.method === 'POST' && path === '/api/pipeline') {
        const body = await readBody(req);
        const sessionId = String(body.sessionId || 'anonymous');
        const s = sessionOf(sessionId);
        const idea = String(body.idea || '').trim();
        if (!idea) return sendJson(res, 400, { ok: false, error: '缺少 idea' });
        if (s.pipeline && s.pipeline.status === 'running') {
          return sendJson(res, 409, { ok: false, error: '已有一条流水线在跑，先取消或等它结束' });
        }
        const mode = ['semi', 'auto'].includes(body.mode) ? body.mode : (s.mode === 'auto' ? 'auto' : 'semi');
        const runId = 'p' + randomBytes(5).toString('hex');
        const root = String(body.root || '').trim() || join(DATA_DIR, 'runs', runId);
        const ctrl = new AbortController();
        const entry = {
          runId, idea, mode, root, ctrl, status: 'running', stage: 'requirement', label: '需求',
          startedAt: Date.now(), checkpoint: null, askResolve: null, result: null, error: null,
        };
        s.pipeline = entry;
        s.mode = mode;
        broadcast('state', statePayload(sessionId));
        const ask = (payload) => new Promise((resolve) => {
          entry.checkpoint = payload;
          entry.askResolve = (v) => { entry.checkpoint = null; entry.askResolve = null; resolve(v); };
          broadcast('pipeline', { runId, sessionId, type: 'checkpoint', ...payload });
          broadcast('state', statePayload(sessionId));
        });
        const onEvent = (ev) => {
          if (ev.type === 'stage') { entry.stage = ev.stage; entry.label = ev.label; }
          broadcast('pipeline', { runId, sessionId, ...ev });
          broadcast('state', statePayload(sessionId));
        };
        runPipeline({
          idea, mode, root, signal: ctrl.signal, onEvent, ask,
          keys: settings.keys, endpoints: settings.endpoints,
          media: {
            imageKey: settings.keys['minimax-h3'] || '',
            imageEndpoint: settings.endpoints['minimax-h3'] || '',
            spark: sparkCredentialsComplete() ? sparkCredentials() : null,
          },
        }).then((r) => {
          entry.status = r.cancelled ? 'cancelled' : (r.ok ? 'done' : 'failed');
          entry.result = r;
          entry.error = r.error || null;
          entry.endedAt = Date.now();
          entry.stage = 'done';
          broadcast('pipeline', { runId, sessionId, type: 'end', ok: r.ok, cancelled: !!r.cancelled, error: r.error || null });
          broadcast('state', statePayload(sessionId));
        }).catch((e) => {
          entry.status = ctrl.signal.aborted ? 'cancelled' : 'failed';
          entry.error = String(e?.message || e);
          entry.endedAt = Date.now();
          broadcast('pipeline', { runId, sessionId, type: 'end', ok: false, error: entry.error });
          broadcast('state', statePayload(sessionId));
        });
        return sendJson(res, 200, { ok: true, runId, root, mode });
      }
      if (req.method === 'POST' && path === '/api/pipeline/answer') {
        const body = await readBody(req);
        const s = sessionOf(body.sessionId || 'anonymous');
        if (!s.pipeline || !s.pipeline.askResolve) return sendJson(res, 404, { ok: false, error: '当前没有等待确认的流水线' });
        s.pipeline.askResolve(Boolean(body.approve));
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === 'POST' && path === '/api/pipeline/cancel') {
        const body = await readBody(req);
        const s = sessionOf(body.sessionId || 'anonymous');
        if (!s.pipeline || s.pipeline.status !== 'running') return sendJson(res, 404, { ok: false, error: '没有在跑的流水线' });
        try { s.pipeline.ctrl.abort(); } catch { /* ignore */ }
        if (s.pipeline.askResolve) { try { s.pipeline.askResolve(false); } catch { /* ignore */ } }
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === 'GET' && path === '/api/pipeline/status') {
        const sessionId = String(url.searchParams.get('session') || 'anonymous');
        const s = sessionOf(sessionId);
        if (!s.pipeline) return sendJson(res, 200, { ok: true, pipeline: null });
        const p = s.pipeline;
        return sendJson(res, 200, {
          ok: true,
          runId: p.runId, mode: p.mode, root: p.root, status: p.status,
          stage: p.stage, label: p.label, checkpoint: p.checkpoint || null,
          startedAt: p.startedAt, endedAt: p.endedAt || null,
          error: p.error || null,
          result: p.status === 'running' ? null : p.result,
        });
      }
      if (req.method === 'POST' && path === '/api/pipeline/report') {
        const body = await readBody(req);
        const sessionId = String(body.sessionId || 'anonymous');
        const s = sessionOf(sessionId);
        const status = ['running', 'done', 'failed'].includes(body.status) ? body.status : 'running';
        const stage = String(body.stage || '').trim() || 'stage';
        const label = String(body.label || '').trim() || stage;
        if (status === 'running') {
          s.pipeline = {
            runId: 'ds',
            status: 'running',
            stage,
            label,
            startedAt: (s.pipeline && s.pipeline.startedAt) || Date.now(),
            root: String(body.root || (s.pipeline && s.pipeline.root) || ''),
            checkpoint: null,
            ctrl: null,
            askResolve: null,
            result: null,
            error: null,
          };
          broadcast('pipeline', { type: 'stage', stage, label, detail: String(body.detail || '') });
        } else {
          if (!s.pipeline) s.pipeline = { runId: 'ds', stage, label, startedAt: Date.now(), root: String(body.root || '') };
          s.pipeline.status = status;
          s.pipeline.label = label;
          s.pipeline.endedAt = Date.now();
          if (status === 'failed') s.pipeline.error = String(body.detail || '');
          broadcast('pipeline', { type: 'end', ok: status === 'done', error: status === 'failed' ? String(body.detail || '') : null });
        }
        broadcast('state', statePayload(sessionId));
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === 'POST' && path === '/api/pipeline/checkpoint') {
        const body = await readBody(req);
        const sessionId = String(body.sessionId || 'anonymous');
        const s = sessionOf(sessionId);
        s.pipeline = {
          runId: 'ds',
          status: 'waiting',
          stage: 'checkpoint',
          label: String(body.label || '等你拍板'),
          startedAt: (s.pipeline && s.pipeline.startedAt) || Date.now(),
          root: String((s.pipeline && s.pipeline.root) || ''),
          checkpoint: {
            prompt: String(body.prompt || ''),
            detail: String(body.detail || ''),
            at: Date.now(),
          },
          decision: null,
          ctrl: null,
          askResolve: null,
          result: null,
          error: null,
        };
        broadcast('pipeline', { type: 'checkpoint', prompt: String(body.prompt || ''), detail: String(body.detail || '') });
        broadcast('state', statePayload(sessionId));
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === 'GET' && path === '/api/pipeline/decision') {
        const sessionId = String(url.searchParams.get('session') || 'anonymous');
        const s = sessionOf(sessionId);
        if (!s.pipeline) return sendJson(res, 200, { ok: true, decision: null, waiting: false });
        const decision = s.pipeline.decision || null;
        if (decision) {
          s.pipeline.decision = null;
          s.pipeline.checkpoint = null;
          s.pipeline.status = 'running';
          s.pipeline.stage = 'running';
          s.pipeline.label = '继续';
          broadcast('state', statePayload(sessionId));
        }
        return sendJson(res, 200, { ok: true, decision, waiting: !decision && Boolean(s.pipeline.checkpoint) });
      }
      if (req.method === 'POST' && path === '/api/pipeline/clear') {
        const body = await readBody(req);
        const sessionId = String(body.sessionId || 'anonymous');
        const s = sessionOf(sessionId);
        s.pipeline = null;
        broadcast('state', statePayload(sessionId));
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === 'POST' && path === '/api/pipeline/decision') {
        const body = await readBody(req);
        const sessionId = String(body.sessionId || 'anonymous');
        const s = sessionOf(sessionId);
        if (!s.pipeline || !s.pipeline.checkpoint) return sendJson(res, 404, { ok: false, error: '当前没有等确认的事项' });
        s.pipeline.decision = body.approve ? 'yes' : 'no';
        s.pipeline.checkpoint = null;
        broadcast('state', statePayload(sessionId));
        return sendJson(res, 200, { ok: true, decision: s.pipeline.decision });
      }
      if (req.method === 'POST' && path === '/api/report') {
        const body = await readBody(req);
        const result = reportOutcome(body);
        return sendJson(res, result.ok ? 200 : 404, result);
      }
      if (req.method === 'POST' && path === '/api/transcribe') {
        const body = await readBody(req);
        const s = sessionOf(body.sessionId || 'anonymous');
        const started = Date.now();
        beginWorker(s, 'spark-x2.6');
        broadcast('state', statePayload(s.id));
        try {
          const result = await transcribeFile(body.audioPath, sparkCredentials());
          recordCall({ sessionId: s.id, modelId: 'spark-x2.6', kind: 'transcribe', ok: true, durationMs: Date.now() - started });
          return sendJson(res, 200, { ...result, engine: 'xfyun-iat' });
        } catch (e) {
          recordCall({ sessionId: s.id, modelId: 'spark-x2.6', kind: 'transcribe', ok: false, durationMs: Date.now() - started, error: String(e?.message || e) });
          return sendJson(res, 500, { ok: false, error: String(e?.message || e) });
        } finally {
          endWorker(s, 'spark-x2.6');
          broadcast('state', statePayload(s.id));
        }
      }
      if (req.method === 'POST' && path === '/api/tts') {
        const body = await readBody(req);
        const s = sessionOf(body.sessionId || 'anonymous');
        const started = Date.now();
        beginWorker(s, 'spark-x2.6');
        broadcast('state', statePayload(s.id));
        try {
          const outputPath = body.outputPath || join(DATA_DIR, 'tts', `tts-${Date.now()}.mp3`);
          const result = await synthesizeToFile(body.text, sparkCredentials(), outputPath, body.voice);
          recordCall({ sessionId: s.id, modelId: 'spark-x2.6', kind: 'tts', ok: true, durationMs: Date.now() - started });
          return sendJson(res, 200, { ...result, engine: 'xfyun-tts' });
        } catch (e) {
          recordCall({ sessionId: s.id, modelId: 'spark-x2.6', kind: 'tts', ok: false, durationMs: Date.now() - started, error: String(e?.message || e) });
          return sendJson(res, 500, { ok: false, error: String(e?.message || e) });
        } finally {
          endWorker(s, 'spark-x2.6');
          broadcast('state', statePayload(s.id));
        }
      }
      if (req.method === 'POST' && path === '/api/execute/async') {
        const body = await readBody(req);
        const s = sessionOf(body.sessionId || 'anonymous');
        if (s.transition !== 'idle') {
          return sendJson(res, 409, { ok: false, code: 'TRANSITIONING', error: `当前正在${s.transition === 'warming' ? '预热' : '停止'}模型，请稍后再发送` });
        }
        const rawTasks = Array.isArray(body.tasks) ? body.tasks.slice(0, 12) : [];
        const tasks = [];
        for (const t of rawTasks) {
          if (Array.isArray(t.subtasks) && t.subtasks.length) {
            for (const sub of t.subtasks.slice(0, 12)) {
              tasks.push({ ...t, ...sub, id: sub.id || `${t.id || 't'}-${tasks.length + 1}`, parentId: t.id || null, subtasks: undefined });
            }
          } else if (s.gear === 'turbo' && t.autoSplit !== false && Array.isArray(t.paths) && t.paths.length > 1) {
            for (const p of t.paths.slice(0, 12)) {
              tasks.push({ ...t, id: `${t.id || 't'}-${tasks.length + 1}`, parentId: t.id || null, goal: `${t.goal || ''}（文件：${p}）`, paths: [p], subtasks: undefined });
            }
          } else {
            tasks.push(t);
          }
        }
        if (!tasks.length) return sendJson(res, 400, { ok: false, error: 'tasks 为空' });
        let plans;
        try {
          plans = tasks.map((t) => planTask(t, s.gear, s.id));
        } catch (e) {
          return sendJson(res, 500, { ok: false, error: `plan failed: ${String(e?.message || e)}` });
        }
        const blocked = plans.filter((p) => p.needsConfig || !['route', 'direct', 'unhandled'].includes(p.routing.action));
        if (blocked.length) {
          return sendJson(res, 400, {
            ok: false, code: 'PLAN_BLOCKED',
            error: blocked.map((p) => p.routing.reason || p.routing.action).join('；') || '计划被闸门阻断',
          });
        }
        const invalidOwners = tasks.filter((t, i) => {
          const p = plans[i];
          const requested = String(t.modelId || t.owner || '');
          const gated = (p.routing.matchedGates || []).length > 0;
          const allowed = GEAR_ALLOWED_MODELS[s.gear] || [DS];
          return !gated && requested && !allowed.includes(requested);
        });
        if (invalidOwners.length) {
          return sendJson(res, 400, {
            ok: false, code: 'MODEL_NOT_ALLOWED',
            error: `${s.gear} 档不允许这些 owner：${invalidOwners.map((t) => t.id || t.goal).join('、')}`,
          });
        }
        const selfTasks = plans
          .map((p, index) => {
            const t = tasks[index];
            const requested = String(t.modelId || t.owner || '');
            const gated = (p.routing.matchedGates || []).length > 0;
            const allowed = GEAR_ALLOWED_MODELS[s.gear] || [DS];
            const effectiveOwner = gated ? p.owner : (requested && allowed.includes(requested) ? requested : DS);
            return { p, t, requested, gated, effectiveOwner };
          })
          .filter((x) => {
            const allowed = GEAR_ALLOWED_MODELS[s.gear] || [DS];
            if (!x.gated && x.requested && !allowed.includes(x.requested)) {
              return false;
            }
            return x.effectiveOwner === DS;
          })
          .map((x) => ({
            id: x.p.taskPackage.task_id,
            goal: x.p.taskPackage.goal,
            prompt: x.p.dispatchPrompt || x.p.prompt,
            owner: DS,
            acceptance: x.p.taskPackage.acceptance,
          }));
        const externalCount = plans.filter((p, index) => {
          const t = tasks[index];
          const requested = String(t.modelId || t.owner || '');
          const gated = (p.routing.matchedGates || []).length > 0;
          const allowed = GEAR_ALLOWED_MODELS[s.gear] || [DS];
          if (!gated && requested && !allowed.includes(requested)) return false;
          const effectiveOwner = gated ? p.owner : (requested && allowed.includes(requested) ? requested : DS);
          return effectiveOwner !== DS;
        }).length;
        const jobId = randomBytes(6).toString('hex');
        s.asyncJobs[jobId] = {
          id: jobId, status: 'running', startedAt: Date.now(),
          selfTasks: selfTasks.map((t) => t.id),
          externalTasks: externalCount,
        };
        broadcast('state', statePayload(s.id));
        (async () => {
          try {
            const r = await fetch(`http://127.0.0.1:${port}/api/execute`, {
              method: 'POST',
              headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
              body: JSON.stringify({ sessionId: s.id, tasks: body.tasks, completed: body.completed || [] }),
            });
            const data = await r.json().catch(() => ({}));
            s.asyncJobs[jobId].status = r.ok ? 'done' : 'failed';
            s.asyncJobs[jobId].result = data;
          } catch (e) {
            s.asyncJobs[jobId].status = 'failed';
            s.asyncJobs[jobId].error = String(e?.message || e);
          }
          s.asyncJobs[jobId].endedAt = Date.now();
          broadcast('state', statePayload(s.id));
        })();
        return sendJson(res, 200, {
          ok: true, jobId, status: 'running', selfTasks,
          externalTasks: externalCount,
          dependencyEnforced: true,
          note: '外部任务已在后台启动。先执行 selfTasks，完成后再查 /api/job?id=jobId 或调用 mmr_job。',
        });
      }
      if (req.method === 'GET' && path === '/api/job') {
        const body = { id: url.searchParams.get('id') || '' };
        const s = sessionOf(url.searchParams.get('session') || 'anonymous');
        const job = s.asyncJobs[body.id];
        if (!job) return sendJson(res, 404, { ok: false, error: 'job not found' });
        return sendJson(res, 200, { ok: true, job });
      }
      if (req.method === 'POST' && path === '/api/execute') {
        const body = await readBody(req);
        const s = sessionOf(body.sessionId || 'anonymous');
        if (s.transition !== 'idle') {
          return sendJson(res, 409, { ok: false, code: 'TRANSITIONING', error: `当前正在${s.transition === 'warming' ? '预热' : '停止'}模型，请稍后再发送` });
        }
        const policy = s.gear === 'direct' ? DIRECT_POLICY : (GEARS[s.gear] || GEARS.standard);
        const limit = Math.max(1, Math.min(12, Number(policy.maxWorkers) || 1));
        const rawTasks = Array.isArray(body.tasks) ? body.tasks.slice(0, 12) : [];
        const hasExplicitPlan = rawTasks.length > 0 && rawTasks.every((t) => Array.isArray(t.subtasks) && t.subtasks.length > 0);
        const needsPlan = rawTasks.some((t) => (Array.isArray(t.paths) && t.paths.length > 1) || (Array.isArray(t.requires) && t.requires.length > 1));
        if (s.gear !== 'turbo' && needsPlan && !hasExplicitPlan) {
          return sendJson(res, 400, {
            ok: false,
            code: 'PLAN_REQUIRED',
            error: '标准/经济档需要 DS 先做语义分析并给出 subtasks（id/goal/owner/acceptance/depends_on）；只有极速档允许对多文件/多模态任务直接按 paths/requires 自动拆。',
          });
        }
        const tasks = [];
        for (const t of rawTasks) {
          if (Array.isArray(t.subtasks) && t.subtasks.length) {
            for (const sub of t.subtasks.slice(0, 12)) {
              tasks.push({ ...t, ...sub, id: sub.id || `${t.id || 't'}-${tasks.length + 1}`, parentId: t.id || null, subtasks: undefined });
            }
          } else if (s.gear === 'turbo' && t.autoSplit !== false && Array.isArray(t.paths) && t.paths.length > 1) {
            for (const p of t.paths.slice(0, 12)) {
              tasks.push({
                ...t,
                id: `${t.id || 't'}-${tasks.length + 1}`,
                parentId: t.id || null,
                goal: `${t.goal || ''}（文件：${p}）`,
                paths: [p],
                subtasks: undefined,
              });
            }
          } else {
            tasks.push(t);
          }
        }
        const runTasks = tasks.slice(0, 12);
        const completed = new Set((Array.isArray(body.completed) ? body.completed : []).map(String));
        const results = new Array(runTasks.length);
        runTasks.forEach((t, i) => {
          if (t.id && completed.has(String(t.id))) {
            results[i] = {
              ok: true, action: 'self', completed: true, id: String(t.id), parentId: t.parentId || null,
              model: DS, message: '该 DS 任务在上一轮已完成',
            };
          }
        });
        const started = Date.now();
        let next = 0;
        let active = 0;

        const runOne = async (task, index) => {
          let plan;
          try {
            plan = planTask(task, s.gear, s.id);
          } catch (e) {
            results[index] = { ok: false, id: task.id || null, parentId: task.parentId || null, blocked: 'plan_error', error: String(e?.message || e) };
            return;
          }
          const gated = (plan.routing.matchedGates || []).length > 0;
          const requested = String(task.modelId || task.owner || '');
          const allowed = GEAR_ALLOWED_MODELS[s.gear] || [DS];
          const modelId = gated ? plan.owner : (requested || DS);
          if (!gated && requested && !allowed.includes(requested)) {
            results[index] = {
              ok: false, id: task.id || null, parentId: task.parentId || null, blocked: 'model_not_allowed',
              gate: [], owner: plan.owner, model: requested,
              error: `${s.gear} 档不允许把未命中闸门的任务派给 ${requested}；只能用 ${allowed.join(' / ')}。`,
            };
            return;
          }
          if (plan.needsConfig || plan.routing.action === 'needs_config') {
            results[index] = {
              ok: false, id: task.id || null, parentId: task.parentId || null, blocked: 'needs_config',
              gate: plan.routing.matchedGates || [], owner: plan.owner, model: modelId,
              reason: plan.routing.reason || plan.routing.warnings?.[0] || '',
            };
            return;
          }
          if (!['route', 'direct', 'unhandled'].includes(plan.routing.action)) {
            results[index] = {
              ok: false, id: task.id || null, parentId: task.parentId || null, blocked: 'not_executable',
              action: plan.routing.action, gate: plan.routing.matchedGates || [], owner: plan.owner, model: modelId,
            };
            return;
          }
          if (modelId === DS) {
            results[index] = {
              ok: true, action: 'self', id: task.id || null, parentId: task.parentId || null,
              taskId: plan.taskPackage.task_id, gear: s.gear, gate: plan.routing.matchedGates || [],
              owner: DS, model: DS, prompt: plan.dispatchPrompt || plan.prompt,
              message: 'DS 任务由当前会话执行；闸门已判定，不能改派。',
            };
            return;
          }
          if (!CHAT_MODELS.has(modelId)) {
            const hint = modelId === 'spark-x2.6' ? 'mmr_transcribe / mmr_tts'
              : modelId === 'minimax-h3' ? 'mmr_image' : '对应外接工具';
            results[index] = {
              ok: false, id: task.id || null, parentId: task.parentId || null, blocked: 'tool_required',
              gate: plan.routing.matchedGates || [], owner: modelId, model: modelId, hint,
              message: `${modelId} 不能用文本 chat 执行；请用 ${hint}。闸门优先级高于档位。`,
            };
            return;
          }

          const ctx = prepareContext(task.context);
          const prompt = String(task.prompt || `${task.goal || ''}\n验收：${(task.acceptance || []).join('；') || '按任务要求'}`);
          const taskCtrl = new AbortController();
          const untrackTask = trackController(s, taskCtrl);
          const raceUnregs = [];
          const callStarted = Date.now();
          const candidates = (policy.race && !gated)
            ? [modelId, ...(allowed.filter((m) => m !== modelId && CHAT_MODELS.has(m)))].slice(0, 2)
            : [modelId];
          for (const m of candidates) beginWorker(s, m);
          broadcast('state', statePayload(s.id));

          let final = null;
          let executedModel = modelId;
          let lastError = '';
          let attempts = 0;
          try {
            if (candidates.length > 1) {
              const controllers = candidates.map(() => new AbortController());
              controllers.forEach((c) => raceUnregs.push(trackController(s, c)));
              const tries = candidates.map((m, i) => chatOnce(
                m, prompt, settings.keys[m] || '', settings.endpoints[m] || '',
                {
                  model: m === modelId ? task.model : undefined,
                  maxTokens: Number(task.maxTokens) || undefined,
                  context: ctx.text,
                  signal: controllers[i].signal,
                  onDelta: liveDelta(s, m),
                },
              ).then((r) => ({ m, r, i })).catch((e) => ({ m, error: String(e?.message || e), i })));
              try {
                const winner = await Promise.any(tries.map((p) => p.then((x) => {
                  if (x.error) throw new Error(x.error);
                  return x;
                })));
                controllers.forEach((c, i) => { if (i !== winner.i) c.abort(); });
                final = winner.r;
                executedModel = winner.m;
                attempts = 1;
              } catch (e) {
                lastError = String(e?.errors?.[0]?.message || e?.message || e);
              }
            } else {
              const maxAttempts = Math.max(1, Number(policy.retries) + 1);
              const maxTokens = Number(task.maxTokens) || undefined;
              for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
                attempts = attempt;
                try {
                  final = await chatOnce(
                    modelId, prompt, settings.keys[modelId] || '', settings.endpoints[modelId] || '',
                    { model: task.model, maxTokens, context: ctx.text, signal: taskCtrl.signal, onDelta: liveDelta(s, modelId) },
                  );
                  break;
                } catch (e) {
                  lastError = String(e?.message || e);
                }
              }
            }

            if (!final) {
              recordCall({ sessionId: s.id, modelId, kind: 'execute', ok: false, durationMs: Date.now() - callStarted, models: candidates, error: lastError });
              results[index] = {
                ok: false, id: task.id || null, parentId: task.parentId || null, blocked: 'execution_failed',
                gate: plan.routing.matchedGates || [], owner: executedModel, plannedOwner: plan.owner, model: modelId,
                attempts, error: lastError,
              };
              return;
            }

            recordCall({
              sessionId: s.id, modelId: executedModel, kind: 'execute', ok: true,
              durationMs: Date.now() - callStarted, models: candidates, cacheHit: ctx.hit, ...usageOf(final),
            });

            let review = null;
            if ((policy.review === 'targeted' || policy.review === 'spot_check') && executedModel !== 'glm-5.3') {
              review = await reviewResult(task, plan, final, ctx.text);
            }
            results[index] = {
              ok: true, action: 'chat', id: task.id || null, parentId: task.parentId || null,
              taskId: plan.taskPackage.task_id, gear: s.gear,
              gate: plan.routing.matchedGates || [], owner: executedModel, plannedOwner: plan.owner,
              model: final.model || executedModel,
              overriddenFrom: requested && requested !== executedModel ? requested : undefined,
              attempts, cacheHit: ctx.hit, contextKey: ctx.key,
              race: candidates.length > 1 ? { enabled: true, candidates } : undefined,
              review, ...final,
            };
          } finally {
            raceUnregs.forEach((fn) => fn());
            untrackTask();
            for (const m of candidates) endWorker(s, m);
            broadcast('state', statePayload(s.id));
          }
        };

        const statuses = runTasks.map((t) => ({
          state: t.id && completed.has(String(t.id)) ? 'done' : 'pending',
        }));
        const byId = new Map();
        runTasks.forEach((t, i) => { if (t.id) byId.set(String(t.id), i); });
        const depsOf = (t) => (Array.isArray(t.depends_on) ? t.depends_on.map(String) : []);
        const idOf = (t, i) => String(t.id || `__task_${i}`);
        const skip = (i, code, deps, error) => {
          statuses[i].state = 'skipped';
          const t = runTasks[i];
          results[i] = { ok: false, id: idOf(t, i), parentId: t.parentId || null, blocked: code, dependencies: deps, error };
        };
        await new Promise((resolve) => {
          const pump = () => {
            let changed = true;
            while (changed) {
              changed = false;
              for (let i = 0; i < runTasks.length; i += 1) {
                if (statuses[i].state !== 'pending') continue;
                const deps = depsOf(runTasks[i]);
                if (!deps.length) continue;
                const missing = deps.filter((d) => !byId.has(d));
                if (missing.length) {
                  skip(i, 'dependency_missing', missing, `依赖不存在：${missing.join(', ')}`);
                  changed = true;
                  continue;
                }
                const failed = deps.filter((d) => ['failed', 'skipped'].includes(statuses[byId.get(d)].state));
                if (failed.length) {
                  skip(i, 'dependency_failed', failed, `依赖失败：${failed.join(', ')}`);
                  changed = true;
                  continue;
                }
                const selfDeps = deps.filter((d) => statuses[byId.get(d)].state === 'self');
                if (selfDeps.length) {
                  skip(i, 'waiting_self', selfDeps, `等待 DS 完成 self 任务后再继续：${selfDeps.join(', ')}`);
                  changed = true;
                }
              }
            }
            while (active < limit) {
              const index = statuses.findIndex((st, i) => st.state === 'pending'
                && depsOf(runTasks[i]).every((d) => statuses[byId.get(d)]?.state === 'done'));
              if (index < 0) break;
              statuses[index].state = 'running';
              active += 1;
              runOne(runTasks[index], index)
                .then(() => {
                  const r = results[index];
                  statuses[index].state = !r ? 'failed' : r.action === 'self' ? 'self' : r.ok ? 'done' : 'failed';
                })
                .catch(() => { statuses[index].state = 'failed'; })
                .finally(() => { active -= 1; pump(); });
            }
            if (active === 0) {
              for (let i = 0; i < runTasks.length; i += 1) {
                if (statuses[i].state === 'pending') {
                  skip(i, 'dependency_blocked', depsOf(runTasks[i]), '依赖未完成或存在循环依赖');
                }
              }
              resolve();
            }
          };
          pump();
        });
        const resumeSelf = results.filter((r) => r && r.action === 'self' && !r.completed && r.id).map((r) => r.id);
        const waitingSelf = results.filter((r) => r && r.blocked === 'waiting_self' && r.id).map((r) => r.id);
        return sendJson(res, 200, {
          ok: true, gear: s.gear, maxWorkers: limit, wallMs: Date.now() - started,
          policy: { retries: policy.retries, review: policy.review, race: policy.race, cache: policy.cache },
          dependencyEnforced: true, cache: contextCache.size, tasks: runTasks.length, results,
          resume: resumeSelf.length ? {
            selfTasks: resumeSelf,
            waiting: waitingSelf,
            completed: [...completed],
            note: '先完成 selfTasks，再把 completed 数组（含这些 id）传回 mmr_execute，即可接着跑 waiting 里的下游任务。',
          } : null,
        });
      }
      if (req.method === 'POST' && path === '/api/fanout') {
        const body = await readBody(req);
        const s = sessionOf(body.sessionId || 'anonymous');
        if (s.transition !== 'idle') {
          return sendJson(res, 409, { ok: false, code: 'TRANSITIONING', error: `当前正在${s.transition === 'warming' ? '预热' : '停止'}模型，请稍后再发送` });
        }
        const policy = s.gear === 'direct' ? DIRECT_POLICY : (GEARS[s.gear] || GEARS.standard);
        const limit = Math.max(1, Math.min(12, Number(policy.maxWorkers) || 1));
        const tasks = Array.isArray(body.tasks) ? body.tasks.slice(0, 12) : [];
        const results = new Array(tasks.length);
        const started = Date.now();
        let next = 0;
        let active = 0;
        const runOne = async (task, index) => {
          const modelId = String(task.modelId || '');
          const ctx = prepareContext(task.context);
          const ctrl = new AbortController();
          const untrack = trackController(s, ctrl);
          const started = Date.now();
          beginWorker(s, modelId);
          broadcast('state', statePayload(s.id));
          try {
            const result = await chatOnce(
              modelId,
              task.prompt,
              settings.keys[modelId] || '',
              settings.endpoints[modelId] || '',
              { model: task.model, maxTokens: task.maxTokens || undefined, context: ctx.text, signal: ctrl.signal, onDelta: liveDelta(s, modelId) },
            );
            recordCall({ sessionId: s.id, modelId, kind: 'fanout', ok: true, durationMs: Date.now() - started, cacheHit: ctx.hit, ...usageOf(result) });
            results[index] = { ok: true, id: task.id || null, modelId, ...result, cacheHit: ctx.hit, contextKey: ctx.key };
          } catch (e) {
            recordCall({ sessionId: s.id, modelId, kind: 'fanout', ok: false, durationMs: Date.now() - started, error: String(e?.message || e) });
            results[index] = { ok: false, id: task.id || null, modelId, error: String(e?.message || e) };
          } finally {
            untrack();
            endWorker(s, modelId);
            broadcast('state', statePayload(s.id));
          }
        };
        await new Promise((resolve) => {
          const pump = () => {
            if (next >= tasks.length && active === 0) { resolve(); return; }
            while (active < limit && next < tasks.length) {
              const index = next++;
              active += 1;
              runOne(tasks[index], index).finally(() => { active -= 1; pump(); });
            }
          };
          pump();
        });
        return sendJson(res, 200, {
          ok: true,
          gear: s.gear,
          maxWorkers: limit,
          wallMs: Date.now() - started,
          cache: contextCache.size,
          results,
        });
      }
      if (req.method === 'POST' && path === '/api/chat') {
        const body = await readBody(req);
        const modelId = String(body.modelId || '');
        const s = sessionOf(body.sessionId || 'anonymous');
        if (s.transition !== 'idle') {
          return sendJson(res, 409, { ok: false, code: 'TRANSITIONING', error: `当前正在${s.transition === 'warming' ? '预热' : '停止'}模型，请稍后再发送` });
        }
        const ctx = prepareContext(body.context);
        const ctrl = new AbortController();
        const untrack = trackController(s, ctrl);
        const started = Date.now();
        beginWorker(s, modelId);
        broadcast('state', statePayload(s.id));
        try {
          const result = await chatOnce(
            modelId,
            body.prompt,
            settings.keys[modelId] || '',
            settings.endpoints[modelId] || '',
            { model: body.model, maxTokens: body.maxTokens || undefined, context: ctx.text, signal: ctrl.signal, onDelta: liveDelta(s, modelId) },
          );
          recordCall({ sessionId: s.id, modelId, kind: 'chat', ok: true, durationMs: Date.now() - started, cacheHit: ctx.hit, ...usageOf(result) });
          return sendJson(res, 200, { ...result, cacheHit: ctx.hit, contextKey: ctx.key });
        } catch (e) {
          recordCall({ sessionId: s.id, modelId, kind: 'chat', ok: false, durationMs: Date.now() - started, error: String(e?.message || e) });
          return sendJson(res, 500, { ok: false, error: String(e?.message || e) });
        } finally {
          untrack();
          endWorker(s, modelId);
          broadcast('state', statePayload(s.id));
        }
      }
      if (req.method === 'POST' && path === '/api/image') {
        const body = await readBody(req);
        const s = sessionOf(body.sessionId || 'anonymous');
        const started = Date.now();
        beginWorker(s, 'minimax-h3');
        broadcast('state', statePayload(s.id));
        try {
          const outputPath = body.outputPath || join(DATA_DIR, 'media', `minimax-${Date.now()}.jpeg`);
          const result = await generateImage(
            body.prompt,
            settings.keys['minimax-h3'] || '',
            settings.endpoints['minimax-h3'] || '',
            { aspectRatio: body.aspectRatio, outputPath, model: body.model },
          );
          recordCall({ sessionId: s.id, modelId: 'minimax-h3', kind: 'image', ok: true, durationMs: Date.now() - started });
          return sendJson(res, 200, result);
        } catch (e) {
          recordCall({ sessionId: s.id, modelId: 'minimax-h3', kind: 'image', ok: false, durationMs: Date.now() - started, error: String(e?.message || e) });
          return sendJson(res, 500, { ok: false, error: String(e?.message || e) });
        } finally {
          endWorker(s, 'minimax-h3');
          broadcast('state', statePayload(s.id));
        }
      }
      if (req.method === 'POST' && path === '/api/route') {
        const body = await readBody(req);
        const result = planTask(body.task || body, body.gear, String(body.sessionId || 'anonymous'));
        return sendJson(res, 200, result);
      }
      if (req.method === 'POST' && path === '/api/telemetry') {
        const body = await readBody(req);
        const sessionId = String(body.sessionId || 'anonymous');
        const s = sessionOf(sessionId);
        const wasBusy = s.busy;
        s.busy = Boolean(body.busy);
        s.tokPerSec = Math.max(0, Math.min(1e6, Number(body.tokPerSec) || 0));
        s.workers = Math.max(0, Math.min(32, Number(body.workers) || 0));
        s.updatedAt = Date.now();
        if (wasBusy !== s.busy) broadcast('state', statePayload(sessionId));
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === 'POST' && path === '/api/lease') {
        const body = await readBody(req);
        const owner = clampText(body.owner, 120) || 'unknown';
        leases.set(owner, Date.now());
        lastLeaseAt = Date.now();
        return sendJson(res, 200, { ok: true, leases: leases.size });
      }
      if (req.method === 'POST' && path === '/api/release') {
        const body = await readBody(req);
        leases.delete(clampText(body.owner, 120) || 'unknown');
        return sendJson(res, 200, { ok: true, leases: leases.size });
      }
      if (req.method === 'GET' && path === '/api/credits') {
        return sendJson(res, 200, await creditsPayload());
      }
      if (req.method === 'GET' && path === '/api/settings') {
        return sendJson(res, 200, { ok: true, settings: settingsPublic(), models: modelList() });
      }
      if (req.method === 'POST' && path === '/api/settings') {
        const body = await readBody(req);
        const next = { ...settings };
        if (body.defaultGear) next.defaultGear = normalizeGear(body.defaultGear, settings.defaultGear);
        if (body.keys && typeof body.keys === 'object') {
          next.keys = { ...settings.keys };
          for (const id of MODEL_IDS) {
            if (typeof body.keys[id] === 'string') next.keys[id] = body.keys[id].trim();
          }
        }
        if (body.endpoints && typeof body.endpoints === 'object') {
          next.endpoints = { ...settings.endpoints };
          for (const id of MODEL_IDS) {
            if (typeof body.endpoints[id] === 'string') next.endpoints[id] = body.endpoints[id].trim();
          }
        }
        if (body.providers && typeof body.providers === 'object') {
          next.providers = { ...settings.providers };
          for (const id of MODEL_IDS) {
            const p = body.providers[id];
            if (p && typeof p === 'object') {
              next.providers[id] = {
                provider: String(p.provider || '').trim(),
                model: String(p.model || '').trim(),
              };
            }
          }
        }
        if (body.credentials && typeof body.credentials === 'object') {
          next.credentials = { ...(settings.credentials || {}) };
          next.keys = { ...(next.keys || settings.keys) };
          for (const id of MODEL_IDS) {
            const c = body.credentials[id];
            if (!c || typeof c !== 'object') continue;
            const prev = next.credentials[id] || {};
            const merged = {
              appid: typeof c.appid === 'string' && c.appid.trim() ? c.appid.trim() : (prev.appid || ''),
              apikey: typeof c.apikey === 'string' && c.apikey.trim() ? c.apikey.trim() : (prev.apikey || ''),
              apisecret: typeof c.apisecret === 'string' && c.apisecret.trim() ? c.apisecret.trim() : (prev.apisecret || ''),
            };
            next.credentials[id] = merged;
            if (id === 'spark-x2.6' && merged.apikey) next.keys[id] = merged.apikey;
          }
        }
        saveSettings(next);
        broadcast('state', statePayload('anonymous'));
        return sendJson(res, 200, { ok: true, settings: settingsPublic() });
      }
      if (req.method === 'POST' && path === '/api/test') {
        const body = await readBody(req);
        return sendJson(res, 200, await apiTestKey(body));
      }
      if (req.method === 'GET' && path === '/api/export') {
        const kind = url.searchParams.get('kind') === 'tasks' ? 'tasks' : 'decisions';
        const file = kind === 'tasks' ? FILES.tasks : FILES.decisions;
        const body = existsSync(file) ? readFileSync(file, 'utf8') : '';
        res.writeHead(200, {
          'content-type': 'application/x-ndjson; charset=utf-8',
          'content-disposition': `attachment; filename="${kind}.jsonl"`,
          'cache-control': 'no-store',
        });
        res.end(body);
        return;
      }
      return sendJson(res, 404, { ok: false, error: `unknown endpoint: ${req.method} ${path}` });
    } catch (e) {
      log('api error', path, String(e?.stack || e));
      return sendJson(res, 400, { ok: false, error: String(e?.message || e) });
    }
  }

  return sendJson(res, 404, { ok: false, error: 'not found' });
}

/* ───────────────────────── 生命周期 ───────────────────────── */

function writeDaemonInfo() {
  writeJsonAtomic(FILES.daemon, {
    pid: process.pid,
    port,
    token: TOKEN,
    version: VERSION,
    startedAt: STARTED_AT,
    dataDir: DATA_DIR,
    managed: MANAGED,
  });
}

function removeDaemonInfo() {
  try {
    const info = readJson(FILES.daemon, null);
    if (info && info.pid === process.pid) rmSync(FILES.daemon, { force: true });
  } catch { /* ignore */ }
}

function shutdown(reason) {
  if (closing) return;
  closing = true;
  log('shutdown', reason);
  for (const res of sseClients) {
    try { res.end(); } catch { /* ignore */ }
  }
  sseClients.clear();
  const done = () => { removeDaemonInfo(); process.exit(0); };
  try {
    server.close(done);
  } catch {
    done();
  }
  setTimeout(done, 1500).unref();
}

async function listenWithRetry(attempt = 0) {
  return await new Promise((resolve, reject) => {
    const s = http.createServer((req, res) => { void handle(req, res); });
    s.requestTimeout = 0;
    s.on('error', (e) => {
      if (e?.code === 'EADDRINUSE' && attempt < 5) {
        log('port in use, retrying', attempt + 1);
        setTimeout(() => listenWithRetry(attempt + 1).then(resolve, reject), 200);
      } else {
        reject(e);
      }
    });
    s.listen(0, '127.0.0.1', () => {
      server = s;
      port = s.address().port;
      resolve();
    });
  });
}

async function main() {
  loadHistory();
  await listenWithRetry();
  writeDaemonInfo();
  log('ready', { pid: process.pid, port, version: VERSION, dataDir: DATA_DIR, managed: MANAGED });
  process.stdout.write(`MMR_READY ${JSON.stringify({
    pid: process.pid, port, token: TOKEN, version: VERSION,
    startedAt: STARTED_AT, dataDir: DATA_DIR, managed: MANAGED,
  })}\n`);

  // 心跳：租约过期的宿主不会永久占住内核
  setInterval(() => {
    const now = Date.now();
    for (const [owner, at] of leases) {
      if (now - at > 60000) leases.delete(owner);
    }
    if (MANAGED && !STANDALONE && leases.size === 0 && now - STARTED_AT > 120000 && now - lastLeaseAt > 120000) {
      shutdown('no active host lease');
    }
  }, 10000).unref();
}

for (const sig of ['SIGINT', 'SIGTERM', 'SIGBREAK']) {
  process.on(sig, () => shutdown(sig));
}
process.on('uncaughtException', (e) => {
  log('uncaughtException', String(e?.stack || e));
  shutdown('uncaughtException');
});
process.on('unhandledRejection', (e) => {
  log('unhandledRejection', String(e?.stack || e));
});

main().catch((e) => {
  log('fatal', String(e?.stack || e));
  process.stderr.write(`MMR_FATAL ${String(e?.message || e)}\n`);
  process.exit(1);
});
