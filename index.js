/**
 * 多模型路由 · Host 半边（方案 B）
 *
 * 职责边界：
 *   - 拉起 / 守护 / 回收 router daemon（独立 Node 子进程）
 *   - 把 daemon 的 HTTP API 以同源 `/mm-router/*` 暴露给 Web 前端
 *   - 注册 3 个模型工具 + 1 段系统提示词 + `/mmr` 人类命令
 *   - 采集真实 token 流速，推给 daemon 供运行条显示
 *
 * 路由判定、任务包、决策日志、控制台全部在 daemon 里；
 * 宿主崩溃不会带走 daemon，daemon 崩溃也不会拖垮宿主。
 */
import { spawn, spawnSync } from 'node:child_process';
import {
  appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync,
  rmSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import os from 'node:os';

const HERE = dirname(fileURLToPath(import.meta.url));
const DAEMON = join(HERE, 'daemon.mjs');
const PKG = (() => {
  try { return JSON.parse(readFileSync(join(HERE, 'package.json'), 'utf8')); }
  catch { return { version: '0.0.0' }; }
})();
const DSH_HOME = process.env.DSH_HOME || join(os.homedir(), '.dsh');
const DATA_DIR = process.env.MMR_DATA_DIR || join(DSH_HOME, 'multi-model-router');
const HOST_LOG = join(DATA_DIR, 'host.log');
const DAEMON_INFO = join(DATA_DIR, 'daemon.json');
const ROUTE_PREFIX = '/mm-router';
const LEASE_OWNER = `dsh-host-${process.pid}`;
const START_TIMEOUT_MS = 15000;

mkdirSync(DATA_DIR, { recursive: true });

export const name = 'multi-model-router';
export const inject = ['tools', 'webServer', 'systemPrompt'];
export const optional = ['commands'];

/* ───────────────────────── 日志 ───────────────────────── */

function hostLog(...args) {
  const line = `[${new Date().toISOString()}] ${args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}\n`;
  try { appendFileSync(HOST_LOG, line); } catch { /* ignore */ }
}

/* ───────────────────────── 子进程管理 ───────────────────────── */

const status = {
  state: 'stopped', // stopped | starting | ready | error
  info: null,
  child: null,
  owned: false,
  error: null,
  starting: null,
  restarts: 0,
  restartTimer: null,
  leaseTimer: null,
  disposed: false,
  stopping: false,
};

// 最近一次用户切换的模式，用来给系统提示注入对应契约。
let cachedMode = 'manual';

function resetLifecycle() {
  clearTimeout(status.restartTimer);
  clearInterval(status.leaseTimer);
  status.state = 'stopped';
  status.info = null;
  status.child = null;
  status.owned = false;
  status.error = null;
  status.starting = null;
  status.restarts = 0;
  status.restartTimer = null;
  status.leaseTimer = null;
  status.disposed = false;
  status.stopping = false;
}

function readDaemonInfo() {
  try {
    const raw = JSON.parse(readFileSync(DAEMON_INFO, 'utf8'));
    const port = Number(raw.port);
    const token = String(raw.token || '');
    if (!Number.isInteger(port) || port <= 0 || port > 65535 || !token) return null;
    return { ...raw, port, token };
  } catch {
    return null;
  }
}

function pidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try { process.kill(n, 0); return true; } catch { return false; }
}

function sleep(ms) {
  return new Promise((resolve) => { const t = setTimeout(resolve, ms); t.unref?.(); });
}

function findNode() {
  const explicit = String(process.env.MMR_NODE || '').trim();
  if (explicit && existsSync(explicit)) return explicit;

  try {
    const probe = spawnSync('node', ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 4000 });
    if (probe.status === 0 && /^v\d+\./.test(String(probe.stdout || '').trim())) return 'node';
  } catch { /* 继续找内置运行时 */ }

  const candidates = [];
  const runtimeRoot = join(DSH_HOME, 'dsh-runtimes');
  try {
    for (const entry of readdirSync(runtimeRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      candidates.push(join(runtimeRoot, entry.name, 'dependencies', 'node', 'bin', 'node.exe'));
      candidates.push(join(runtimeRoot, entry.name, 'dependencies', 'node', 'bin', 'node'));
    }
  } catch { /* 没有运行时目录 */ }

  for (const c of [
    join(dirname(process.execPath), 'resources', 'runtime', 'node', 'node.exe'),
    join(dirname(process.execPath), 'runtime', 'node', 'node.exe'),
    process.env.DSH_NODE,
  ]) {
    if (c) candidates.push(c);
  }
  for (const c of candidates) {
    try { if (c && existsSync(c) && statSync(c).isFile()) return c; } catch { /* ignore */ }
  }
  return '';
}

function launchSpec() {
  const node = findNode();
  if (node) {
    return {
      command: node,
      args: [DAEMON],
      extraEnv: {},
      note: node === 'node' ? 'PATH node' : node,
      electronFallback: false,
    };
  }
  // 桌面版没有独立 node 时，退回 Electron 的 Node 模式。
  // 内核是纯 Node 脚本，不加载 DSH 的 native addon，因此可以这样跑。
  return {
    command: process.execPath,
    args: [DAEMON],
    extraEnv: { ELECTRON_RUN_AS_NODE: '1' },
    note: 'electron-as-node',
    electronFallback: true,
  };
}

function daemonUrl(info, path) {
  return `http://127.0.0.1:${info.port}${path}`;
}

function consoleUrl(info) {
  return info ? `http://127.0.0.1:${info.port}/console?token=${info.token}` : null;
}

function daemonRequest(info, path, { method = 'GET', body = null, timeout = 5000, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    if (!info) return reject(new Error('router daemon 未启动'));
    const data = body == null ? null : Buffer.from(JSON.stringify(body));
    const req = http.request({
      host: '127.0.0.1',
      port: info.port,
      path,
      method,
      timeout,
      headers: {
        authorization: `Bearer ${info.token}`,
        accept: 'application/json',
        ...(data ? { 'content-type': 'application/json', 'content-length': data.length } : {}),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = {};
        try { json = text ? JSON.parse(text) : {}; } catch { json = { ok: false, error: text.slice(0, 800) }; }
        if (res.statusCode >= 400) {
          const err = new Error(json?.error || `daemon HTTP ${res.statusCode}`);
          err.status = res.statusCode;
          err.json = json;
          return reject(err);
        }
        resolve(json);
      });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('daemon 响应超时')));
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

function startLeaseHeartbeat() {
  clearInterval(status.leaseTimer);
  const beat = () => {
    if (!status.info || status.disposed) return;
    daemonRequest(status.info, '/api/lease', {
      method: 'POST', body: { owner: LEASE_OWNER }, timeout: 2500,
    }).catch(() => { /* 心跳失败由下一次 ensure 重建 */ });
  };
  beat();
  status.leaseTimer = setInterval(beat, 15000);
  status.leaseTimer.unref?.();
}

function adoptDaemon(info) {
  status.info = info;
  status.state = 'ready';
  status.error = null;
  status.owned = false;
  startLeaseHeartbeat();
  hostLog('attached existing daemon', info.port, info.pid);
}

function scheduleRestart(reason) {
  if (status.disposed || status.stopping) return;
  const attempt = status.restarts + 1;
  status.restarts = attempt;
  if (attempt > 5) {
    status.state = 'error';
    status.error = `内核连续退出 5 次（${reason}），已停止自动重启。查看 ${HOST_LOG}`;
    hostLog(status.error);
    return;
  }
  const delay = Math.min(1000 * 2 ** (attempt - 1), 10000);
  clearTimeout(status.restartTimer);
  status.restartTimer = setTimeout(() => {
    status.restartTimer = null;
    ensureDaemon().catch((e) => {
      hostLog('restart failed', String(e?.message || e));
      scheduleRestart('restart failed');
    });
  }, delay);
  status.restartTimer.unref?.();
}

async function spawnDaemon() {
  const spec = launchSpec();
  hostLog('spawning daemon', spec.note, spec.command);
  const child = spawn(spec.command, spec.args, {
    cwd: HERE,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      MMR_DATA_DIR: DATA_DIR,
      MMR_MANAGED: '1',
      ...spec.extraEnv,
    },
  });
  status.child = child;
  status.owned = true;

  let stdoutBuf = '';
  let stderrTail = '';
  let settled = false;

  return await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch { /* ignore */ }
      reject(new Error(`router daemon 启动超时（${START_TIMEOUT_MS / 1000}s）。stderr: ${stderrTail.slice(-500)}`));
    }, START_TIMEOUT_MS);
    timer.unref?.();

    const settleOk = (info) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      status.info = info;
      status.state = 'ready';
      status.error = null;
      status.restarts = 0;
      startLeaseHeartbeat();
      hostLog('daemon ready', info.port, info.pid);
      resolve(info);
    };
    const settleErr = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      status.state = 'error';
      status.error = String(err?.message || err);
      hostLog('daemon start failed', status.error, stderrTail.slice(-1000));
      reject(err);
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk;
      let idx;
      while ((idx = stdoutBuf.indexOf('\n')) >= 0) {
        const line = stdoutBuf.slice(0, idx).trim();
        stdoutBuf = stdoutBuf.slice(idx + 1);
        if (!line) continue;
        if (line.startsWith('MMR_READY ')) {
          try {
            const info = JSON.parse(line.slice('MMR_READY '.length));
            if (!info.port || !info.token) throw new Error('握手缺少 port/token');
            settleOk(info);
          } catch (e) {
            settleErr(new Error(`无法解析 daemon 握手: ${String(e?.message || e)}`));
          }
        } else {
          hostLog('daemon stdout', line.slice(0, 1000));
        }
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderrTail = (stderrTail + chunk).slice(-4000);
      hostLog('daemon stderr', String(chunk).trim().slice(0, 1000));
    });

    child.on('error', (e) => settleErr(e));
    child.on('exit', (code, signal) => {
      hostLog('daemon exit', { code, signal });
      status.child = null;
      if (!settled) {
        settleErr(new Error(`router daemon 退出（code=${code}, signal=${signal}）。stderr: ${stderrTail.slice(-500)}`));
      }
      if (status.stopping || status.disposed) return;
      const wasReady = status.state === 'ready';
      status.state = 'stopped';
      status.info = null;
      clearInterval(status.leaseTimer);
      if (wasReady) scheduleRestart(`exit ${code ?? signal}`);
    });
  });
}

async function doStart() {
  if (status.disposed) throw new Error('router 插件已卸载');
  status.state = 'starting';
  status.error = null;

  // 1) 已有健康实例（例如另一个 DSH 窗口拉起的）→ 直接接管，共享同一内核
  const existing = readDaemonInfo();
  if (existing) {
    try {
      const h = await daemonRequest(existing, '/health', { timeout: 1500 });
      if (h?.ok) {
        adoptDaemon(existing);
        return existing;
      }
    } catch { /* 不健康，继续清理 */ }
    if (pidAlive(existing.pid)) {
      try { await daemonRequest(existing, '/api/shutdown', { method: 'POST', timeout: 1000 }); } catch { /* ignore */ }
      await sleep(250);
    }
    try { unlinkSync(DAEMON_INFO); } catch { /* ignore */ }
  }

  // 2) 拉起新实例
  try {
    const info = await spawnDaemon();
    return info;
  } catch (e) {
    status.state = 'error';
    status.error = String(e?.message || e);
    throw e;
  }
}

function ensureDaemon() {
  if (status.state === 'ready' && status.info) return Promise.resolve(status.info);
  if (status.starting) return status.starting;
  const p = doStart().finally(() => { if (status.starting === p) status.starting = null; });
  status.starting = p;
  return p;
}

async function stopDaemon() {
  status.stopping = true;
  status.disposed = true;
  clearTimeout(status.restartTimer);
  clearInterval(status.leaseTimer);
  status.restartTimer = null;
  status.leaseTimer = null;

  const info = status.info;
  const owned = status.owned;
  const child = status.child;
  status.info = null;
  status.state = 'stopped';
  status.child = null;

  if (!info) return;
  if (owned) {
    // 自己拉起的实例：优雅关闭，失败再强杀
    try { await daemonRequest(info, '/api/shutdown', { method: 'POST', timeout: 1200 }); } catch { /* ignore */ }
    setTimeout(() => {
      try { child?.kill('SIGTERM'); } catch { /* ignore */ }
      setTimeout(() => { try { child?.kill('SIGKILL'); } catch { /* ignore */ } }, 1200).unref?.();
    }, 300).unref?.();
  } else {
    // 共享实例：只释放租约，由 daemon 的空闲回收逻辑退出
    try { await daemonRequest(info, '/api/release', { method: 'POST', body: { owner: LEASE_OWNER }, timeout: 1200 }); } catch { /* ignore */ }
  }
}

/* ───────────────────────── 同源代理 ───────────────────────── */

function sendJson(res, statusCode, value) {
  const body = JSON.stringify(value);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(body);
}

async function readRequestBody(req, limit = 2 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error('request body too large');
    chunks.push(chunk);
  }
  return chunks.length ? Buffer.concat(chunks) : null;
}

function handleProxy(req, res, tailPath) {
  const info = status.info;
  if (!info) return sendJson(res, 503, { ok: false, error: 'router daemon 尚未就绪' });

  if (tailPath === '/events' || tailPath.startsWith('/events?')) {
    const upstream = http.request({
      host: '127.0.0.1', port: info.port, path: tailPath, method: 'GET', timeout: 0,
      headers: { authorization: `Bearer ${info.token}`, accept: 'text/event-stream' },
    }, (up) => {
      res.writeHead(up.statusCode || 200, {
        'content-type': up.headers['content-type'] || 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      });
      up.on('data', (chunk) => { try { res.write(chunk); } catch { /* client gone */ } });
      up.on('end', () => { try { res.end(); } catch { /* ignore */ } });
      up.on('error', () => { try { res.end(); } catch { /* ignore */ } });
    });
    upstream.on('error', () => { try { res.end(); } catch { /* ignore */ } });
    req.on('close', () => { try { upstream.destroy(); } catch { /* ignore */ } });
    upstream.end();
    return;
  }

  void (async () => {
    try {
      const body = req.method === 'GET' || req.method === 'HEAD' ? null : await readRequestBody(req);
      const upstream = http.request({
        host: '127.0.0.1',
        port: info.port,
        path: tailPath,
        method: req.method,
        timeout: 15000,
        headers: {
          authorization: `Bearer ${info.token}`,
          accept: req.headers.accept || 'application/json',
          ...(body ? { 'content-type': req.headers['content-type'] || 'application/json', 'content-length': body.length } : {}),
        },
      }, (up) => {
        res.writeHead(up.statusCode || 502, {
          'content-type': up.headers['content-type'] || 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          ...(up.headers['content-disposition'] ? { 'content-disposition': up.headers['content-disposition'] } : {}),
        });
        up.on('data', (chunk) => { try { res.write(chunk); } catch { /* client gone */ } });
        up.on('end', () => { try { res.end(); } catch { /* ignore */ } });
        up.on('error', () => { try { res.end(); } catch { /* ignore */ } });
      });
      upstream.on('timeout', () => upstream.destroy(new Error('daemon upstream timeout')));
      upstream.on('error', (e) => {
        if (!res.headersSent) sendJson(res, 502, { ok: false, error: String(e?.message || e) });
        else { try { res.end(); } catch { /* ignore */ } }
      });
      if (body) upstream.write(body);
      upstream.end();
    } catch (e) {
      sendJson(res, 400, { ok: false, error: String(e?.message || e) });
    }
  })();
}

/* ───────────────────────── 工具与指令 ───────────────────────── */

const JSON_OUTPUT = {
  schema: { type: 'object', additionalProperties: true },
  render: (_args, value) => [{
    type: 'text',
    text: typeof value === 'string' ? value : JSON.stringify(value, null, 2),
  }],
};

const ROUTE_INPUT = {
  type: 'object',
  additionalProperties: false,
  required: ['goal'],
  properties: {
    goal: { type: 'string', description: '任务目标，一句话说清交付物；可包含上下文。' },
    paths: { type: 'array', items: { type: 'string' }, description: '涉及的文件/目录路径，用于高危路径与密钥判定。' },
    attachments: {
      type: 'array',
      description: '附件描述；只需 name 与 mime，不需要上传内容。',
      items: {
        type: 'object', additionalProperties: false, required: ['mime'],
        properties: { name: { type: 'string' }, mime: { type: 'string' } },
      },
    },
    requires: {
      type: 'array',
      items: { type: 'string', enum: ['audio_in', 'video_in', 'image_gen', 'video_gen', 'audio_gen', 'gui_control', 'computer_use', '3d_out', 'cad', 'embodied', 'security_audit', 'vuln_scan', 'review'] },
      description: '显式声明的能力需求，直接参与硬闸门。',
    },
    tools: { type: 'array', items: { type: 'string' }, description: '任务会用到的工具名，例如 gui.click、computer.type。' },
    acceptance: { type: 'array', items: { type: 'string' }, description: '可执行的验收标准；为空会标记 acceptance_missing。' },
    context_files: { type: 'array', items: { type: 'string' }, description: '只给相关文件切片，写进任务包。' },
    gear: { type: 'string', enum: ['direct', 'turbo', 'standard', 'economy'], description: '覆盖会话档位；默认使用用户当前档位。' },
  },
};

function sessionIdOf(exec) {
  try { return String(exec?.agent?.id || 'anonymous'); } catch { return 'anonymous'; }
}

async function callRoute(args, exec) {
  const info = await ensureDaemon();
  return await daemonRequest(info, '/api/route', {
    method: 'POST',
    timeout: 15000,
    body: {
      sessionId: sessionIdOf(exec),
      gear: args.gear,
      task: {
        goal: args.goal,
        paths: args.paths || [],
        attachments: args.attachments || [],
        requires: args.requires || [],
        tools: args.tools || [],
        acceptance: args.acceptance || [],
        context_files: args.context_files || [],
      },
    },
  });
}

// 半自动/全自动模式下 DS 要按这个契约自己推进；外部模型只负责审查与媒体。
const PIPELINE_WORKFLOW = {
  manual: null,
  semi: [
    '1 需求：自己分析，写出可验收的需求；产出后用 mmr_ask 发到调度器栏等用户拍板',
    '2 方案：自己写步骤与批次，产出后再用 mmr_ask 拍板一次（不要用对话提问）',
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

async function callStatus(exec) {
  const info = await ensureDaemon();
  const s = await daemonRequest(info, `/api/state?session=${encodeURIComponent(sessionIdOf(exec))}`, { timeout: 5000 });
  return {
    ok: true,
    version: s.version,
    pid: s.pid,
    port: s.port,
    startedAt: s.startedAt,
    uptimeMs: s.uptimeMs,
    consoleUrl: s.consoleUrl,
    dataDir: s.dataDir,
    decisionCount: s.decisionCount,
    sessionId: s.sessionId,
    gear: s.gear,
    gearLabel: s.gearLabel,
    direct: s.direct,
    busy: s.busy,
    tokPerSec: s.tokPerSec,
    mainModel: s.mainModel,
    mainModelLabel: s.mainModelLabel,
    workers: s.workers,
    lastDecision: s.lastDecision,
    recentDecisions: (s.recentDecisions || []).slice(0, 5),
    mode: s.mode || 'manual',
    pipeline: s.pipeline || null,
    workflow: PIPELINE_WORKFLOW[s.mode || 'manual'],
    gears: s.gears,
    models: (s.models || []).map((m) => ({
      id: m.id, label: m.label, short: m.short, vendor: m.vendor,
      role: m.role, core: m.core, external: m.external, configured: m.configured,
    })),
  };
}

async function callSetGear(gear, exec) {
  const info = await ensureDaemon();
  return await daemonRequest(info, '/api/gear', {
    method: 'POST',
    timeout: 5000,
    body: { sessionId: sessionIdOf(exec), gear },
  });
}

async function callReport(args, exec) {
  const info = await ensureDaemon();
  return await daemonRequest(info, '/api/report', {
    method: 'POST',
    timeout: 5000,
    body: {
      sessionId: sessionIdOf(exec),
      taskId: args.taskId,
      status: args.status,
      error: args.error || '',
    },
  });
}

async function callTranscribe(args, exec) {
  const info = await ensureDaemon();
  return await daemonRequest(info, '/api/transcribe', {
    method: 'POST',
    timeout: 120000,
    body: { sessionId: sessionIdOf(exec), audioPath: args.audioPath },
  });
}

async function callTts(args, exec) {
  const info = await ensureDaemon();
  return await daemonRequest(info, '/api/tts', {
    method: 'POST',
    timeout: 120000,
    body: {
      sessionId: sessionIdOf(exec),
      text: args.text,
      outputPath: args.outputPath || '',
      voice: args.voice || 'xiaoyan',
    },
  });
}

async function callImage(args, exec) {
  const info = await ensureDaemon();
  return await daemonRequest(info, '/api/image', {
    method: 'POST',
    timeout: 150000,
    body: {
      sessionId: sessionIdOf(exec),
      prompt: args.prompt,
      aspectRatio: args.aspectRatio || '1:1',
      outputPath: args.outputPath || '',
      model: args.model || 'image-01',
    },
  });
}

async function callChat(args, exec) {
  const info = await ensureDaemon();
  return await daemonRequest(info, '/api/chat', {
    method: 'POST',
    timeout: 0,
    body: {
      sessionId: sessionIdOf(exec),
      modelId: args.modelId,
      prompt: args.prompt,
      model: args.model || '',
      maxTokens: args.maxTokens || undefined,
      context: args.context || '',
    },
  });
}

async function callContract(exec) {
  const info = await ensureDaemon();
  const d = await daemonRequest(info, '/api/mode', { timeout: 5000 });
  const mode = d && d.mode ? d.mode : 'manual';
  return {
    ok: true,
    mode,
    workflow: PIPELINE_WORKFLOW[mode] || null,
    hint: mode === 'manual'
      ? '手动模式：照平时直接执行，不拆阶段。'
      : '按 workflow 逐段执行：每进一段用 mmr_stage 报到「调度器」栏；半自动在需求和方案后各用 mmr_ask 等拍板。',
  };
}

async function callAsk(args, exec) {
  const info = await ensureDaemon();
  const sessionId = sessionIdOf(exec);
  await daemonRequest(info, '/api/pipeline/checkpoint', {
    method: 'POST',
    timeout: 15000,
    body: {
      sessionId,
      label: args.label || '',
      prompt: args.prompt || '',
      detail: args.detail || '',
    },
  });
  const timeout = Number(args.timeoutMs) > 0 ? Number(args.timeoutMs) : 1800000;
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    await sleep(1500);
    const d = await daemonRequest(info, `/api/pipeline/decision?session=${encodeURIComponent(sessionId)}`, { timeout: 15000 });
    if (d.decision) return { ok: true, decision: d.decision };
    if (d.waiting === false) return { ok: false, error: '确认被取消或已失效' };
  }
  await daemonRequest(info, '/api/pipeline/clear', { method: 'POST', timeout: 5000, body: { sessionId } }).catch(() => {});
  return { ok: false, timedOut: true, error: '等待确认超时' };
}

async function callStage(args, exec) {  const info = await ensureDaemon();
  return await daemonRequest(info, '/api/pipeline/report', {
    method: 'POST',
    timeout: 15000,
    body: {
      sessionId: sessionIdOf(exec),
      stage: args.stage,
      label: args.label || '',
      detail: args.detail || '',
      status: args.status || 'running',
      root: args.root || '',
    },
  });
}

async function callSetMode(args, exec) {
  const info = await ensureDaemon();
  return await daemonRequest(info, '/api/mode', {
    method: 'POST',
    timeout: 15000,
    body: { sessionId: sessionIdOf(exec), mode: args.mode },
  });
}

async function callFanout(args, exec) {
  const info = await ensureDaemon();
  return await daemonRequest(info, '/api/fanout', {
    method: 'POST',
    timeout: 0,
    body: {
      sessionId: sessionIdOf(exec),
      tasks: Array.isArray(args.tasks) ? args.tasks : [],
    },
  });
}

async function callExecute(args, exec) {
  const info = await ensureDaemon();
  return await daemonRequest(info, '/api/execute', {
    method: 'POST',
    timeout: 0,
    body: {
      sessionId: sessionIdOf(exec),
      tasks: Array.isArray(args.tasks) ? args.tasks : [],
      completed: Array.isArray(args.completed) ? args.completed : [],
    },
  });
}

async function callExecuteAsync(args, exec) {
  const info = await ensureDaemon();
  return await daemonRequest(info, '/api/execute/async', {
    method: 'POST',
    timeout: 15000,
    body: {
      sessionId: sessionIdOf(exec),
      tasks: Array.isArray(args.tasks) ? args.tasks : [],
      completed: Array.isArray(args.completed) ? args.completed : [],
    },
  });
}

async function callJob(args, exec) {
  const info = await ensureDaemon();
  const sid = encodeURIComponent(sessionIdOf(exec));
  const id = encodeURIComponent(String(args.id || ''));
  return await daemonRequest(info, `/api/job?id=${id}&session=${sid}`, { timeout: 15000 });
}

function registerTools(ctx) {
  ctx.effect(() => ctx.tools.register({
    name: 'mmr_route',
    description: [
      '在派活/拆解之前调用多模型路由内核。内核先跑硬闸门（音频、视频、生图、GUI、3D、具身、安全、密钥路径、未知二进制），',
      '命中即返回唯一 owner 与 blocked 列表；未命中则返回 unhandled，让 DeepSeek 按任务包规范拆解。',
      '返回 routing（闸门结论）、taskPackage（结构化任务包）、prompt（给 DeepSeek 的调度指令）。',
      '多文件、多模态、安全审计、跨领域任务必须先调用本工具，不得凭主观判断改派。',
    ].join(''),
    parameters: ROUTE_INPUT,
    output: JSON_OUTPUT,
    timeoutMs: 20000,
    async execute(args, exec) {
      return await callRoute(args || {}, exec);
    },
  }), 'multi-model-router: mmr_route');

  ctx.effect(() => ctx.tools.register({
    name: 'mmr_status',
    description: '查看多模型路由内核状态：当前档位、主控模型、运行速度、最近决策、控制台地址。',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: JSON_OUTPUT,
    timeoutMs: 8000,
    async execute(_args, exec) {
      return await callStatus(exec);
    },
  }), 'multi-model-router: mmr_status');

  ctx.effect(() => ctx.tools.register({
    name: 'mmr_set_gear',
    description: '设置当前会话的调度档位。档位由用户决定；除非用户明确要求，不要自行调用。direct=直连，turbo=极速，standard=标准，economy=经济。',
    parameters: {
      type: 'object', additionalProperties: false, required: ['gear'],
      properties: {
        gear: { type: 'string', enum: ['direct', 'turbo', 'standard', 'economy'] },
      },
    },
    output: JSON_OUTPUT,
    timeoutMs: 8000,
    async execute(args, exec) {
      return await callSetGear(args.gear, exec);
    },
  }), 'multi-model-router: mmr_set_gear');

  ctx.effect(() => ctx.tools.register({
    name: 'mmr_report',
    description: '上报一个已路由任务的执行结果。执行成功传 success；失败传 failed 并附 error。内核据此执行重试/升级 Kimi/连续失败切回直连。',
    parameters: {
      type: 'object', additionalProperties: false, required: ['taskId', 'status'],
      properties: {
        taskId: { type: 'string', description: 'mmr_route 返回的 dispatch.taskId' },
        status: { type: 'string', enum: ['success', 'failed'] },
        error: { type: 'string', description: '失败原因，最多 300 字' },
      },
    },
    output: JSON_OUTPUT,
    timeoutMs: 8000,
    async execute(args, exec) {
      return await callReport(args, exec);
    },
  }), 'multi-model-router: mmr_report');

  ctx.effect(() => ctx.tools.register({
    name: 'mmr_transcribe',
    description: '用讯飞语音听写把本地音频文件转成文字。需要先在控制台配置讯飞 APPID/APIKey/APISecret；支持 ffmpeg 能解码的格式，单次音频不超过约 58 秒。',
    parameters: {
      type: 'object', additionalProperties: false, required: ['audioPath'],
      properties: {
        audioPath: { type: 'string', description: '本地音频文件绝对路径，例如 C:\\...\\meeting.wav' },
      },
    },
    output: JSON_OUTPUT,
    timeoutMs: 120000,
    async execute(args, exec) {
      return await callTranscribe(args, exec);
    },
  }), 'multi-model-router: mmr_transcribe');

  ctx.effect(() => ctx.tools.register({
    name: 'mmr_tts',
    description: '用讯飞语音合成把文字转成 mp3。需要先配置讯飞三元组；可指定输出路径和发音人（默认 xiaoyan）。',
    parameters: {
      type: 'object', additionalProperties: false, required: ['text'],
      properties: {
        text: { type: 'string', description: '要合成的文字，最多约 5000 字节' },
        outputPath: { type: 'string', description: '可选：mp3 输出绝对路径' },
        voice: { type: 'string', description: '可选：讯飞发音人，默认 xiaoyan' },
      },
    },
    output: JSON_OUTPUT,
    timeoutMs: 120000,
    async execute(args, exec) {
      return await callTts(args, exec);
    },
  }), 'multi-model-router: mmr_tts');

  ctx.effect(() => ctx.tools.register({
    name: 'mmr_image',
    description: '用 MiniMax 图片模型生成图片。需要先在控制台配置 MiniMax API Key；支持 1:1、16:9、4:3、3:2、2:3、3:4、9:16 等比例。',
    parameters: {
      type: 'object', additionalProperties: false, required: ['prompt'],
      properties: {
        prompt: { type: 'string', description: '图片描述，尽量具体' },
        aspectRatio: { type: 'string', description: '可选：1:1、16:9、4:3、3:2、2:3、3:4、9:16，默认 1:1' },
        outputPath: { type: 'string', description: '可选：图片输出绝对路径' },
      },
    },
    output: JSON_OUTPUT,
    timeoutMs: 150000,
    async execute(args, exec) {
      return await callImage(args, exec);
    },
  }), 'multi-model-router: mmr_image');

  ctx.effect(() => ctx.tools.register({
    name: 'mmr_chat',
    description: '直接调用 Kimi、GLM、Qwen 或豆包文本模型。豆包默认 Pro，可用 model 覆盖为 doubao-seed-2-1-turbo-260628 等真实模型 ID。',
    parameters: {
      type: 'object', additionalProperties: false, required: ['modelId', 'prompt'],
      properties: {
        modelId: { type: 'string', enum: ['kimi-k3.1-pro', 'glm-5.3', 'qwen-3.8-max', 'doubao-seed-2.1'] },
        prompt: { type: 'string', description: '完整任务或问题，带足上下文' },
        context: { type: 'string', description: '可选：稳定上下文（系统提示/契约/文档切片），相同内容会复用并提高 provider 缓存命中' },
        model: { type: 'string', description: '可选：真实 API 模型 ID，覆盖默认值' },
        maxTokens: { type: 'number', description: '可选：最大输出 token，默认就是该模型上限：Kimi 1048576、GLM/Qwen 131072、豆包 262144' },
      },
    },
    output: JSON_OUTPUT,
    timeoutMs: 2147483647,
    async execute(args, exec) {
      return await callChat(args, exec);
    },
  }), 'multi-model-router: mmr_chat');
  ctx.effect(() => ctx.tools.register({
    name: 'mmr_set_mode',
    description: '切换会话工作模式：manual=直连（手动）、semi=半自动流水线、auto=全自动流水线。切到 manual 会停止正在跑的流水线。',
    parameters: {
      type: 'object', additionalProperties: false, required: ['mode'],
      properties: { mode: { type: 'string', enum: ['manual', 'semi', 'auto'] } },
    },
    output: JSON_OUTPUT,
    timeoutMs: 20000,
    async execute(args, exec) {
      return await callSetMode(args, exec);
    },
  }), 'multi-model-router: mmr_set_mode');

  ctx.effect(() => ctx.tools.register({
    name: 'mmr_stage',
    description: '向「调度器」栏报告当前阶段，让那边像群聊一样看到进度。DS 自己按契约推进时，每进一个阶段调一次；整条流水线结束时传 status:"done"。',
    parameters: {
      type: 'object', additionalProperties: false, required: ['stage'],
      properties: {
        stage: { type: 'string', description: '需求 / 方案 / 实现 / 审查 / 改进 / 媒体 / 打包' },
        label: { type: 'string', description: '可选：给用户看的一句话' },
        detail: { type: 'string', description: '可选：这一步在做什么' },
        status: { type: 'string', enum: ['running', 'done', 'failed'], description: '默认 running' },
        root: { type: 'string', description: '可选：产物目录' },
      },
    },
    output: JSON_OUTPUT,
    timeoutMs: 15000,
    async execute(args, exec) {
      return await callStage(args, exec);
    },
  }), 'multi-model-router: mmr_stage');

  ctx.effect(() => ctx.tools.register({
    name: 'mmr_contract',
    description: '取当前模式的执行契约（不占系统提示）。开工前调一次：manual=直接执行；semi/auto 返回逐段 workflow，按它推进。',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: JSON_OUTPUT,
    timeoutMs: 15000,
    async execute(args, exec) {
      return await callContract(exec);
    },
  }), 'multi-model-router: mmr_contract');

  ctx.effect(() => ctx.tools.register({
    name: 'mmr_ask',
    description: '半自动拍板：把要确认的内容（需求、方案、审查问题或静默安装）发到「调度器」栏，等用户在那里点「同意 / 不同意」。本工具会一直等到用户点了才返回，不要在对话里再问一遍。',
    parameters: {
      type: 'object', additionalProperties: false, required: ['prompt'],
      properties: {
        prompt: { type: 'string', description: '要确认的内容，给用户看的方案摘要' },
        label: { type: 'string', description: '可选：卡片标题，默认“等你拍板”' },
        detail: { type: 'string', description: '可选：补充说明，例如步骤数、影响范围' },
        timeoutMs: { type: 'number', description: '可选：最长等待毫秒，默认 30 分钟' },
      },
    },
    output: JSON_OUTPUT,
    timeoutMs: 2147483647,
    async execute(args, exec) {
      return await callAsk(args, exec);
    },
  }), 'multi-model-router: mmr_ask');

  ctx.effect(() => ctx.tools.register({
    name: 'mmr_fanout',
    description: '按当前档位并发跑多个独立子任务。极速最多 6 路、标准最多 3 路、经济 1 路；支持共享 context 复用。用于长任务拆片后并行执行，不会自动拆任务。',
    parameters: {
      type: 'object', additionalProperties: false, required: ['tasks'],
      properties: {
        tasks: {
          type: 'array', minItems: 1, maxItems: 12,
          items: {
            type: 'object', additionalProperties: false, required: ['modelId', 'prompt'],
            properties: {
              id: { type: 'string' },
              modelId: { type: 'string', enum: ['kimi-k3.1-pro', 'glm-5.3', 'qwen-3.8-max', 'doubao-seed-2.1'] },
              prompt: { type: 'string' },
              context: { type: 'string', description: '可选：多个子任务共享的稳定上下文' },
              model: { type: 'string' },
              maxTokens: { type: 'number', description: '可选：最大输出 token，默认就是该模型上限' },
            },
          },
        },
      },
    },
    output: JSON_OUTPUT,
    timeoutMs: 2147483647,
    async execute(args, exec) {
      return await callFanout(args, exec);
    },
  }), 'multi-model-router: mmr_fanout');

  ctx.effect(() => ctx.tools.register({
    name: 'mmr_execute',
    description: 'DS 先做语义拆解，再按档位执行：先过硬闸门（owner/blocked 优先于档位和手选模型）；调用前应给出 subtasks（id/goal/owner/acceptance/depends_on）。只有极速档允许对分类明显的多文件/多模态任务按 paths/requires 自动拆；标准/经济缺少 subtasks 会返回 PLAN_REQUIRED。DS 任务返回 self 由当前会话执行；音频/生图返回对应工具提示。',
    parameters: {
      type: 'object', additionalProperties: false, required: ['tasks'],
      properties: {
        completed: {
          type: 'array', items: { type: 'string' },
          description: '上一轮已完成的 DS self 任务 id；用于自动继续下游任务',
        },
        tasks: {
          type: 'array', minItems: 1, maxItems: 12,
          items: {
            type: 'object', additionalProperties: false, required: ['goal'],
            properties: {
              id: { type: 'string' },
              goal: { type: 'string' },
              prompt: { type: 'string' },
              context: { type: 'string' },
              autoSplit: { type: 'boolean', description: '默认 true：paths 多于 1 个时按文件自动拆分' },
              subtasks: {
                type: 'array',
                items: {
                  type: 'object', additionalProperties: true,
                  properties: {
                    id: { type: 'string' }, goal: { type: 'string' }, prompt: { type: 'string' },
                    owner: { type: 'string', description: 'DS 分析后指定的模型 id' },
                    modelId: { type: 'string' }, model: { type: 'string' }, maxTokens: { type: 'number', description: '可选：最大输出 token，默认就是该模型上限' },
                    paths: { type: 'array', items: { type: 'string' } },
                    acceptance: { type: 'array', items: { type: 'string' } },
                    depends_on: { type: 'array', items: { type: 'string' } },
                  },
                },
              },
              modelId: { type: 'string', enum: ['kimi-k3.1-pro', 'glm-5.3', 'qwen-3.8-max', 'doubao-seed-2.1'] },
              model: { type: 'string' },
              maxTokens: { type: 'number', description: '可选：最大输出 token，默认就是该模型上限' },
              paths: { type: 'array', items: { type: 'string' } },
              requires: { type: 'array', items: { type: 'string' } },
              attachments: { type: 'array', items: { type: 'object' } },
              acceptance: { type: 'array', items: { type: 'string' } },
            },
          },
        },
      },
    },
    output: JSON_OUTPUT,
    timeoutMs: 2147483647,
    async execute(args, exec) {
      return await callExecute(args, exec);
    },
  }), 'multi-model-router: mmr_execute');

  ctx.effect(() => ctx.tools.register({
    name: 'mmr_execute_async',
    description: '异步调度：先把外部任务放后台跑，立即返回 jobId 和 selfTasks；DS 先做 selfTasks，再用 mmr_job 收结果。闸门仍然优先，不能绕过。',
    parameters: {
      type: 'object', additionalProperties: false, required: ['tasks'],
      properties: {
        completed: { type: 'array', items: { type: 'string' } },
        tasks: { type: 'array', minItems: 1, maxItems: 12, items: { type: 'object', additionalProperties: true } },
      },
    },
    output: JSON_OUTPUT,
    timeoutMs: 30000,
    async execute(args, exec) {
      return await callExecuteAsync(args, exec);
    },
  }), 'multi-model-router: mmr_execute_async');

  ctx.effect(() => ctx.tools.register({
    name: 'mmr_job',
    description: '查询异步调度任务的结果。jobId 由 mmr_execute_async 返回。',
    parameters: {
      type: 'object', additionalProperties: false, required: ['id'],
      properties: { id: { type: 'string' } },
    },
    output: JSON_OUTPUT,
    timeoutMs: 30000,
    async execute(args, exec) {
      return await callJob(args, exec);
    },
  }), 'multi-model-router: mmr_job');
}

function registerPrompt(ctx) {
  let rules = '';
  try { rules = readFileSync(join(HERE, 'core', 'prompt.md'), 'utf8'); } catch { /* 用内置摘要兜底 */ }
  // 模式契约不再塞进系统提示，改成按需调用 mmr_contract 取，省 token。
  const modeContract = () => {
    if (cachedMode !== 'semi' && cachedMode !== 'auto') return '';
    return '当前模式：' + (cachedMode === 'semi' ? '半自动' : '全自动') + '。开工前先调用 mmr_contract 拿契约，按它逐段执行。';
  };
  const base = [
    '【多模型调度已启用】',
    '本会话装有 `mmr_route` / `mmr_status` / `mmr_set_gear` / `mmr_set_mode` / `mmr_stage` / `mmr_ask` / `mmr_report` / `mmr_transcribe` / `mmr_tts` / `mmr_image` / `mmr_chat` / `mmr_fanout` / `mmr_execute` / `mmr_execute_async` / `mmr_job`。凡是跨文件、跨领域、需要多模态输入、需要安全审计、或要拆给多个模型的任务，先调用 `mmr_route` 拿闸门结论与任务包，再执行。',
    '硬闸门命中时 owner 已定，不得改派；blocked 列表里的模型不得派给该子任务。音视频、GUI、3D、生图、安全审计不能回退给 DS 硬做。',
    '音频转写用 `mmr_transcribe`，文字转语音用 `mmr_tts`，图片生成用 `mmr_image`，Kimi/GLM/Qwen/豆包文本任务用 `mmr_chat`；长任务拆成独立子任务后用 `mmr_execute`（先过闸门再按档位并发）或 `mmr_fanout`（纯并发）。闸门优先级永远高于档位和手选模型。',
    '拆解必须由 DS 先做语义分析：把任务拆成能独立验收的 subtasks，写清 owner、acceptance、depends_on，再调用 `mmr_execute`。只有极速档允许对分类明显的多文件/多模态任务直接按 paths/requires 自动拆；标准/经济没有 subtasks 会返回 PLAN_REQUIRED。',
    '如果 `mmr_execute` 返回 `resume`：先执行 `selfTasks` 里的 DS 任务，然后立刻把 `completed` 数组（含这些 id）再传给 `mmr_execute`，继续跑 `waiting` 里的下游任务；不要等用户再催。',
    '需要 DS 和外部模型真正并行时，用 `mmr_execute_async`：它立即返回 jobId 和 selfTasks，DS 先做 selfTasks，再调 `mmr_job` 收外部结果。闸门仍然优先。',
    '`mmr_route` 会返回 `dispatch.taskId` 和 `dispatch.prompt`。owner 不是 DS 时，优先用 `subagent` 把 `dispatch.prompt` 派给 owner；owner 是 DS 时由当前会话执行。执行成功或失败后，必须调用 `mmr_report` 上报 taskId 和 status；失败时内核会返回 retry / escalate / fallback_direct。',
    '档位由用户在会话标题右侧选择，不要自行切换；`mmr_set_gear` 只在用户明确要求时使用。',
    '',
    rules,
  ].join('\n');

  const text = () => [base, modeContract()].filter(Boolean).join('\n');
  ctx.effect(() => ctx.systemPrompt.section({
    name: 'multi-model-router',
    order: 620,
    text,
  }), 'multi-model-router: prompt section');
}

function registerModeSync(ctx) {
  ctx.effect(() => {
    let timer = null;
    const tick = () => {
      void ensureDaemon()
        .then((info) => daemonRequest(info, '/api/mode', { timeout: 3000 }))
        .then((d) => { if (d && d.mode) cachedMode = d.mode; })
        .catch(() => { /* 内核没起来时保持上一次的值 */ });
    };
    tick();
    timer = setInterval(tick, 1000);
    timer.unref?.();
    return () => { if (timer) clearInterval(timer); };
  }, 'multi-model-router: mode sync');
}

function registerCommands(ctx) {
  const commands = ctx.get('commands');
  if (!commands || typeof commands.register !== 'function') return;
  ctx.effect(() => commands.register({
    name: 'mmr',
    description: '多模型路由：/mmr [status | gear direct|turbo|standard|economy | console | route <任务>]',
    input: { hint: 'status | gear <档位> | console | route <任务>' },
    handler: async (invocation) => {
      const raw = String(invocation.rawInput || '').trim();
      const [sub, ...rest] = raw.split(/\s+/);
      try {
        if (!sub || sub === 'status') {
          const s = await callStatus(invocation);
          const d = s.lastDecision;
          return {
            kind: 'success',
            text: [
              `档位：${s.gearLabel}（${s.gear}）｜主控：${s.mainModelLabel}｜速度：${s.tokPerSec} tok/s`,
              d ? `最近决策：${d.ownerLabel || d.owner || d.action} · ${d.matchedGates?.join(', ') || '未命中闸门'}` : '最近决策：无',
              `控制台：${consoleUrl(status.info) || s.consoleUrl}`,
            ].join('\n'),
          };
        }
        if (sub === 'gear') {
          const gear = String(rest[0] || '').toLowerCase();
          if (!['direct', 'turbo', 'standard', 'economy'].includes(gear)) {
            return { kind: 'error', text: '用法：/mmr gear direct|turbo|standard|economy' };
          }
          const s = await callSetGear(gear, invocation);
          return { kind: 'success', text: `档位已切换：${s.gearLabel}（${s.gear}）` };
        }
        if (sub === 'console') {
          return { kind: 'success', text: `本地控制台：${consoleUrl(status.info) || (await callStatus(invocation)).consoleUrl}` };
        }
        if (sub === 'route') {
          const goal = rest.join(' ').trim();
          if (!goal) return { kind: 'error', text: '用法：/mmr route <任务描述>' };
          const r = await callRoute({ goal }, invocation);
          return {
            kind: 'success',
            text: [
              `判定：${r.routing.action}｜归属：${r.routing.ownerLabel || r.routing.owner || '待定'}｜档位：${r.gearLabel}`,
              r.routing.reason || '',
              `任务包：${r.taskPackage.task_id} · 验收 ${r.taskPackage.acceptance.length} 条${r.taskPackage.acceptance_missing ? '（缺验收标准）' : ''}`,
            ].filter(Boolean).join('\n'),
          };
        }
        return { kind: 'error', text: '未知子命令。用法：/mmr [status | gear <档位> | console | route <任务>]' };
      } catch (e) {
        return { kind: 'error', text: `多模型路由失败：${String(e?.message || e)}` };
      }
    },
  }), 'multi-model-router: /mmr command');
}

/* ───────────────────────── 真实流速采集 ───────────────────────── */

function estimateTokens(text) {
  const s = String(text || '');
  let cjk = 0;
  for (const ch of s) {
    const code = ch.codePointAt(0);
    if ((code >= 0x4e00 && code <= 0x9fff) || (code >= 0x3040 && code <= 0x30ff) || (code >= 0xac00 && code <= 0xd7af)) cjk += 1;
  }
  const other = s.length - cjk;
  return Math.ceil(cjk / 1.6 + other / 4);
}

function registerTelemetry(ctx) {
  const streams = new Map();
  let interval = null;

  ctx.effect(() => {
    const off = ctx.on('agent/assistant-stream', (payload) => {
      try {
        const agent = payload?.agent;
        const frame = payload?.frame;
        if (!agent || !frame) return;
        const id = String(agent.id);
        let s = streams.get(id);
        if (!s) {
          s = { chunks: [], busyUntil: 0, wasBusy: false, lastPost: 0 };
          streams.set(id, s);
        }
        if (frame.type === 'start') {
          s.busyUntil = Date.now() + 6000;
        } else if (frame.type === 'chunk') {
          const chunk = frame.chunk;
          if (chunk?.type === 'text-delta' || chunk?.type === 'reasoning-delta') {
            const tokens = estimateTokens(chunk.text);
            if (tokens > 0) {
              s.chunks.push({ t: Date.now(), n: tokens });
              s.busyUntil = Date.now() + 2500;
            }
          }
        } else if (frame.type === 'end') {
          s.busyUntil = Date.now() + 1200;
        }
      } catch { /* telemetry 失败不影响对话 */ }
    });

    interval = setInterval(() => {
      const now = Date.now();
      for (const [id, s] of streams) {
        if (!s.wasBusy && !s.chunks.length && now > s.busyUntil) {
          if (now - (s.lastPost || 0) > 60000) streams.delete(id);
          continue;
        }
        s.chunks = s.chunks.filter((c) => now - c.t <= 3000);
        const tokens = s.chunks.reduce((a, c) => a + c.n, 0);
        const speed = tokens / 3;
        const busy = now < s.busyUntil || tokens > 0;
        if (busy || s.wasBusy) {
          if (status.info) {
            daemonRequest(status.info, '/api/telemetry', {
              method: 'POST', timeout: 2000,
              body: { sessionId: id, busy, tokPerSec: Math.round(speed * 10) / 10 },
            }).catch(() => { /* ignore */ });
          }
          s.lastPost = now;
        }
        s.wasBusy = busy;
        if (!busy && now - s.lastPost > 30000) streams.delete(id);
      }
    }, 1000);
    interval.unref?.();

    return () => {
      try { off?.(); } catch { /* ignore */ }
      if (interval) clearInterval(interval);
      streams.clear();
    };
  }, 'multi-model-router: telemetry');

  ctx.effect(() => ctx.on('agent/disposed', (payload) => {
    try { if (payload?.agent?.id) streams.delete(String(payload.agent.id)); } catch { /* ignore */ }
  }), 'multi-model-router: telemetry cleanup');
}

/* ───────────────────────── 插件入口 ───────────────────────── */

export function apply(ctx) {
  resetLifecycle();
  hostLog(`plugin apply v${PKG.version}`, { dataDir: DATA_DIR, daemon: DAEMON });

  // 同源 API / 控制台入口
  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: ROUTE_PREFIX,
    handler: async (req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const tail = url.pathname.slice(ROUTE_PREFIX.length) || '/';
      const withQuery = `${tail}${url.search}`;

      if (tail === '/' || tail === '/health') {
        try {
          const info = await ensureDaemon();
          const h = await daemonRequest(info, '/health', { timeout: 2000 });
          return sendJson(res, 200, { ok: true, plugin: name, version: PKG.version, daemon: h, consoleUrl: consoleUrl(info) });
        } catch (e) {
          return sendJson(res, 503, { ok: false, error: String(e?.message || e) });
        }
      }
      if (tail === '/console' || tail === '/open') {
        try {
          const info = await ensureDaemon();
          res.writeHead(302, { location: consoleUrl(info), 'cache-control': 'no-store' });
          res.end();
        } catch (e) {
          sendJson(res, 503, { ok: false, error: String(e?.message || e) });
        }
        return;
      }
      if (tail === '/api/console-url') {
        try {
          const info = await ensureDaemon();
          return sendJson(res, 200, { ok: true, url: consoleUrl(info), consoleUrl: consoleUrl(info) });
        } catch (e) {
          return sendJson(res, 503, { ok: false, error: String(e?.message || e) });
        }
      }

      try {
        await ensureDaemon();
      } catch (e) {
        return sendJson(res, 503, { ok: false, error: String(e?.message || e) });
      }
      if (tail === '/events' || tail === '/api/state' || tail === '/api/gear' || tail === '/api/route' || tail === '/api/telemetry' || tail === '/api/settings' || tail === '/api/tasks' || tail === '/api/decisions') {
        return handleProxy(req, res, withQuery);
      }
      return handleProxy(req, res, withQuery);
    },
  }), 'multi-model-router: web routes');

  registerTools(ctx);
  registerPrompt(ctx);
  registerModeSync(ctx);
  registerCommands(ctx);
  registerTelemetry(ctx);

  // 预热：不阻塞插件激活；失败由工具调用时重试
  ctx.effect(() => {
    void ensureDaemon().catch((e) => hostLog('warmup failed', String(e?.message || e)));
  }, 'multi-model-router: warmup');

  // 卸载：只回收自己拉起的实例；共享实例只释放租约
  ctx.effect(() => {
    return () => {
      hostLog('plugin dispose');
      void stopDaemon().catch((e) => hostLog('stop failed', String(e?.message || e)));
    };
  }, 'multi-model-router: lifecycle');
}
