#!/usr/bin/env node
/**
 * L1 硬闸门 + 档位策略（v2：五模型，MiMo 已移除）
 *
 * 用法：
 *   node gate.mjs --selftest
 *   node gate.mjs --demo
 *   node gate.mjs --task task.json --gear turbo|standard|economy
 *   node gate.mjs --stdin
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createMatcher } from './ignore-glob.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const modelsCfg = JSON.parse(readFileSync(join(HERE, 'models.json'), 'utf8'));
const gatesCfg = JSON.parse(readFileSync(join(HERE, 'gates.json'), 'utf8'));
const RISK = JSON.parse(readFileSync(join(HERE, 'risk-paths.json'), 'utf8'));
const MODELS = modelsCfg.models;
const GEARS = gatesCfg.gears;
const POLICY = gatesCfg.policy;

const GEAR_ALIAS = {
  turbo: 'turbo',
  super: 'turbo',
  standard: 'standard',
  efficiency: 'standard',
  balanced: 'standard',
  economy: 'economy',
};

const KNOWN_MIME = [/^text\//i, /^image\//i, /^application\/(pdf|json|xml|javascript)\b/i];

export function can(modelId, capability) {
  const m = MODELS[modelId];
  if (!m) throw new Error(`unknown model: ${modelId}`);
  return (m.can || []).includes(capability);
}

export function assertCan(modelId, capability) {
  if (!can(modelId, capability)) {
    throw new Error(
      `RULE VIOLATION: ${modelId} cannot ${capability} (cannot=${(MODELS[modelId].cannot || []).join(',')})`,
    );
  }
}

function matchDetector(d, task) {
  const atts = task.attachments || [];
  const tools = task.tools || [];
  const paths = task.paths || [];
  const requires = task.requires || [];
  const text = task.text || '';
  switch (d.kind) {
    case 'mimePrefix':
      return atts.some((a) => String(a.mime || '').toLowerCase().startsWith(String(d.value).toLowerCase()));
    case 'toolsAny':
      return tools.some((t) => (d.value || []).some((p) => String(t).startsWith(p)));
    case 'requiresAny':
      return (d.value || []).some((v) => requires.includes(v));
    case 'pathMatch':
      return paths.some((p) => new RegExp(d.value).test(String(p)));
    case 'textAny':
      return (d.value || []).some((v) => text.includes(v));
    default:
      return false;
  }
}

function matchGate(gate, task) {
  const d = gate.detect || {};
  // `any`：任一子检测命中即命中。用于「附件类型 或 显式能力声明」这类复合信号，
  // 例如音频既可能是上传的 audio/* 附件，也可能只是任务信封里 require 了 audio_in。
  if (d.kind === 'any') {
    return (d.value || []).some((sub) => matchDetector(sub, task));
  }
  return matchDetector(d, task);
}

function hasUnknownBinary(task) {
  return (task.attachments || []).some((a) => {
    const mime = String(a.mime || '');
    return !KNOWN_MIME.some((re) => re.test(mime));
  });
}

function pickFallback(capability, blocked) {
  return Object.entries(MODELS)
    .filter(([id, m]) => !blocked.includes(id) && (m.can || []).includes(capability))
    .sort((a, b) => (a[1].price?.out ?? 1e9) - (b[1].price?.out ?? 1e9))
    .map(([id]) => id);
}

/** 命中高危路径时，评审强度升一档 */
const LADDER = {
  tests_only: 'targeted',
  spot_check: 'targeted',
  targeted: 'targeted_full',
  targeted_full: 'targeted_full',
};

export function matchRisk(paths = []) {
  const hits = [];
  const excluded = createMatcher(RISK.exclude || []);
  const candidates = paths.map((p) => String(p)).filter((p) => !excluded(p));
  for (const [id, cat] of Object.entries(RISK.categories || {})) {
    const match = createMatcher(cat.patterns || []);
    const files = candidates.filter((p) => match(p));
    if (files.length) hits.push({ id, label: cat.label, severity: cat.severity, files });
  }
  return hits;
}

export function route(task, gearName = 'standard') {
  const key = GEAR_ALIAS[String(gearName).toLowerCase()] || 'standard';
  const gear = GEARS[key];
  const matched = (gatesCfg.gates || [])
    .filter((g) => matchGate(g, task))
    .sort((a, b) => (b.priority || 0) - (a.priority || 0));

  const blocked = [...new Set(matched.flatMap((g) => g.block || []))];
  const forcedReview = matched.filter((g) => g.reviewForced).map((g) => g.review).filter(Boolean)[0] || null;
  const risk = matchRisk(task.paths || []);

  let reviewStyle = gear.review;
  let reviewBy = gear.reviewModel || null;
  if (risk.length) {
    reviewStyle = LADDER[reviewStyle] || reviewStyle;
    reviewBy = 'glm-5.3';
  }
  if (forcedReview) {
    reviewStyle = 'full_forced';
    reviewBy = forcedReview;
  }

  const scope = new Set(gear.reviewScope || []);
  if (risk.length) scope.add('full_file_for_high_risk');

  const decision = {
    taskId: task.id || null,
    gear: key,
    gearLabel: gear.label,
    action: 'route',
    owner: null,
    reviewBy,
    reviewForced: Boolean(forcedReview),
    highRisk: risk.length ? risk : null,
    blocked,
    matchedGates: matched.map((g) => g.id),
    reasons: matched.map((g) => g.reason),
    unhandled: false,
    selfAllowed: false,
    escalation: [],
    policy: {
      review: reviewStyle,
      reviewScope: scope.size ? [...scope] : null,
      race: gear.race,
      retries: gear.retries,
      maxWorkers: gear.maxWorkers,
      allowStrongModel: gear.allowStrongModel,
      cache: gear.cache,
      fastPath: gear.fastPath,
      selfBudget: gear.selfBudget,
    },
  };

  if (matched.some((g) => g.external)) {
    decision.action = 'external_required';
    decision.owner = null;
    decision.reason = matched.find((g) => g.external).reason;
    decision.reviewBy = null;
    return decision;
  }

  const owners = [...new Set(matched.map((g) => g.owner).filter(Boolean))];
  if (owners.length > 1) decision.conflicts = [`多个闸门给出不同归属: ${owners.join(' / ')}`];

  if (matched.length === 0) {
    decision.unhandled = true;
    const wl = gear.economyWhitelist;
    decision.owner = wl && wl.length ? wl[0] : gear.defaultOwner || POLICY.defaultOwner;
    decision.selfAllowed = decision.owner === 'deepseek-v4.1-flash';
    if (hasUnknownBinary(task) && POLICY.unknownBinary === 'manual_review') {
      decision.action = 'manual_review';
      decision.reason = '存在无法识别的二进制附件，按保守策略转人工确认';
    } else {
      decision.reason = '未命中硬闸门，交回 DS：先拆解分工，再按档位预算执行';
    }
    decision.escalation = pickFallback('code', blocked).slice(0, 2);
    return decision;
  }

  decision.owner = owners[0] || POLICY.defaultOwner;
  decision.reason = matched[0].reason;

  const need = matched[0].requires;
  if (need) {
    try {
      assertCan(decision.owner, need);
    } catch (e) {
      decision.action = 'config_error';
      decision.reason = String(e.message);
      return decision;
    }
    for (const f of pickFallback(need, blocked)) {
      if (f !== decision.owner && !decision.escalation.includes(f)) decision.escalation.push(f);
    }
  }

  decision.selfAllowed = decision.owner === 'deepseek-v4.1-flash' && !blocked.includes('deepseek-v4.1-flash');
  return decision;
}

// ---------- 用例 ----------
const CASES = [
  {
    name: '视频 -> Qwen（MiMo 移除后）',
    gear: 'standard',
    task: { id: 'v1', text: '提取视频字幕', attachments: [{ name: 'a.mp4', mime: 'video/mp4' }] },
    expect: { owner: 'qwen-3.8-max', action: 'route', selfAllowed: false },
  },
  {
    name: '音频 -> 讯飞星火 X2.6（接替 MiMo）',
    gear: 'turbo',
    task: { id: 'a1', text: '整理会议录音', attachments: [{ name: 'm.wav', mime: 'audio/wav' }] },
    expect: { owner: 'spark-x2.6', action: 'route', selfAllowed: false },
  },
  {
    name: '音频（显式 requires，无附件）-> 讯飞',
    gear: 'standard',
    task: { id: 'a2', text: '转写这段录音', requires: ['audio_in'] },
    expect: { owner: 'spark-x2.6', action: 'route' },
  },
  {
    name: '视频（显式 requires，无附件）-> Qwen',
    gear: 'standard',
    task: { id: 'v2', text: '理解这段视频', requires: ['video_in'] },
    expect: { owner: 'qwen-3.8-max', action: 'route' },
  },
  {
    name: '具身 -> 必须外接',
    gear: 'standard',
    task: { id: 'e1', text: '控制机械臂抓取', requires: ['embodied'] },
    expect: { action: 'external_required' },
  },
  {
    name: 'GUI -> 豆包',
    gear: 'standard',
    task: { id: 'g1', text: '在系统里填表', tools: ['gui.click', 'gui.type'] },
    expect: { owner: 'doubao-seed-2.1' },
  },
  {
    name: '生成图片 -> 外接生成位',
    gear: 'standard',
    task: { id: 'i1', text: '做三张海报', requires: ['image_gen'] },
    expect: { owner: 'minimax-h3' },
  },
  {
    name: '安全任务 -> GLM 且极速档也强制评审',
    gear: 'turbo',
    task: { id: 's1', text: '审计登录模块', requires: ['security_audit'] },
    expect: { owner: 'glm-5.3', reviewBy: 'glm-5.3', reviewForced: true },
  },
  {
    name: '密钥路径 -> 强制评审，任何档位不可跳过',
    gear: 'turbo',
    task: { id: 's2', text: '改登录逻辑', paths: ['src/auth/.env'] },
    expect: { owner: 'deepseek-v4.1-flash', reviewBy: 'glm-5.3', reviewForced: true },
  },
  {
    name: '普通任务 -> 交回 DS 拆解（标准档不竞速）',
    gear: 'standard',
    task: { id: 'c1', text: '加一个设置开关', paths: ['src/ui/settings.tsx'] },
    expect: { owner: 'deepseek-v4.1-flash', unhandled: true, 'policy.race': false, 'policy.review': 'targeted' },
  },
  {
    name: '高危路径 auth -> 极速档评审升档',
    gear: 'turbo',
    task: { id: 'r1', text: '改登录会话', paths: ['src/auth/session.ts'] },
    expect: { 'policy.review': 'targeted', reviewBy: 'glm-5.3', 'highRisk.0.id': 'auth' },
  },
  {
    name: '高危路径 migrations -> 标准档升到全文件评审',
    gear: 'standard',
    task: { id: 'r2', text: '加一个迁移', paths: ['db/migrations/001_init.sql'] },
    expect: { 'policy.review': 'targeted_full', 'highRisk.0.id': 'data' },
  },
  {
    name: '测试夹具里的 SQL -> 被 ! 排除，不升档',
    gear: 'standard',
    task: { id: 'r3', text: '改测试数据', paths: ['test/fixtures/sample.sql'] },
    expect: { highRisk: null, 'policy.review': 'targeted' },
  },
  {
    name: '文档里的 auth 路径 -> 被 !*.md 排除',
    gear: 'standard',
    task: { id: 'r4', text: '更新鉴权文档', paths: ['docs/auth/readme.md'] },
    expect: { highRisk: null },
  },
  {
    name: 'vendor 目录整块跳过，不升档',
    gear: 'standard',
    task: { id: 'r5', text: '升级依赖', paths: ['vendor/acme/auth/session.js'] },
    expect: { highRisk: null },
  },
  {
    name: 'node_modules 与生成物整块跳过',
    gear: 'standard',
    task: { id: 'r6', text: '看下生成代码', paths: ['node_modules/x/schema.prisma', 'dist/app.min.js'] },
    expect: { highRisk: null },
  },
  {
    name: '极速档允许竞速、只跑测试',
    gear: 'turbo',
    task: { id: 'c2', text: '加一个设置开关', paths: ['src/ui/settings.tsx'] },
    expect: { 'policy.race': true, 'policy.review': 'tests_only', 'policy.fastPath': true },
  },
  {
    name: '经济档走白名单、缓存强制',
    gear: 'economy',
    task: { id: 'c3', text: '写个正则' },
    expect: { owner: 'deepseek-v4.1-flash', 'policy.cache': 'forced', 'policy.race': false, 'policy.maxWorkers': 1 },
  },
  {
    name: '未知二进制 -> 转人工',
    gear: 'standard',
    task: { id: 'u1', text: '看看这个', attachments: [{ name: 'x.bin', mime: 'application/x-unknown' }] },
    expect: { action: 'manual_review' },
  },
];

function getPath(obj, path) {
  return path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

function runCase(c) {
  const d = route(c.task, c.gear);
  const fails = [];
  for (const [k, v] of Object.entries(c.expect)) {
    const actual = k.includes('.') ? getPath(d, k) : d[k];
    if (actual !== v) fails.push(`${k}: 期望 ${v}，实际 ${actual}`);
  }
  return { d, fails };
}

function selftest() {
  let bad = 0;
  for (const c of CASES) {
    const { d, fails } = runCase(c);
    if (fails.length) {
      bad++;
      console.log(`FAIL  ${c.name}`);
      fails.forEach((f) => console.log(`      - ${f}`));
    } else {
      const where = d.action === 'route' ? d.owner : d.action;
      console.log(`PASS  ${c.name}  -> ${where}${d.reviewForced ? ' [强制评审]' : ''}`);
    }
  }
  console.log(`\n${CASES.length - bad}/${CASES.length} passed`);
  process.exit(bad ? 1 : 0);
}

function demo() {
  for (const c of CASES) {
    const d = route(c.task, c.gear);
    console.log(`\n### ${c.name} (gear=${c.gear})`);
    console.log(JSON.stringify(d, null, 2));
  }
}

const argv = process.argv.slice(2);
const isMain = (() => {
  try {
    return Boolean(process.argv[1]) && fileURLToPath(import.meta.url) === process.argv[1];
  } catch {
    return false;
  }
})();
if (!isMain) {
  // 作为模块被 daemon 导入时不要执行 CLI 分支
} else if (argv.includes('--selftest')) selftest();
else if (argv.includes('--demo')) demo();
else if (argv.includes('--task')) {
  const f = argv[argv.indexOf('--task') + 1];
  const gear = argv.includes('--gear') ? argv[argv.indexOf('--gear') + 1] : 'standard';
  console.log(JSON.stringify(route(JSON.parse(readFileSync(f, 'utf8')), gear), null, 2));
} else if (argv.includes('--stdin')) {
  const chunks = [];
  for await (const ch of process.stdin) chunks.push(ch);
  console.log(JSON.stringify(route(JSON.parse(Buffer.concat(chunks).toString('utf8'))), null, 2));
} else {
  console.log('usage: node gate.mjs --demo | --selftest | --task <file> [--gear turbo|standard|economy] | --stdin');
}
