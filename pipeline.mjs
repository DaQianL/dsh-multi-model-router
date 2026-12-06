// 算子流水线：借用算子枢的调度骨架（需求→方案→并行实现→审查→改进），
// 工人不再用专用包，而是“角色 → 大模型”，模型可来自本插件已配置的任意一家。
// 输出严格 JSON 校验，失败重出一次；文件只允许写进本次任务的 workspace。
import fs from 'node:fs';
import path from 'node:path';
import { chatOnce, maxOutputFor } from './chat.mjs';
import { generateImage } from './media.mjs';
import { synthesizeToFile } from './voice.mjs';

const ROLES = {
  requirement: {
    model: 'glm-5.3',
    system: [
      '你是需求分析员。把一句话构想整理成可验收的需求。',
      '只输出 JSON：{"goal":"一句话目标","acceptance_criteria":["可执行的验收标准"],"constraints":["约束"],"out_of_scope":["明确不做的"]}',
      '验收标准必须能被命令或检查验证；不确定的地方写清楚假设，不要编。',
    ].join('\n'),
    maxTokens: 4000,
  },
  architect: {
    model: 'kimi-k3.1-pro',
    system: [
      '你是方案设计员。根据需求给出实现步骤和批次。',
      '只输出 JSON：{"summary":"方案概述","tech_choices":"选型","steps":[{"no":1,"action":"做什么","files":["相对路径"],"done_when":"怎么算做完"}],"batches":[[1,2],[3]],"note":"一句话"}',
      '规则：每步都必须安排；有依赖的放后面批次；同一批尽量不碰同一个文件；步骤控制在 2~8 步。',
    ].join('\n'),
    maxTokens: 8000,
  },
  coder: {
    model: 'kimi-k3.1-pro',
    system: [
      '你是实现工程师。只做被安排给你的步骤，把需要新增或修改的文件完整写出来。',
      '只输出 JSON：{"files":[{"path":"相对路径","content":"完整文件内容"}],"notes":"做了什么","checks":["建议怎么验证"]}',
      '硬性要求：path 必须是你这组步骤里列出的相对路径；content 是完整文件，不要省略成片段；不要输出解释。',
    ].join('\n'),
    maxTokens: 32000,
  },
  reviewer: {
    model: 'glm-5.3',
    system: [
      '你是质量门禁。审查实现是否满足验收标准。',
      '只输出 JSON：{"verdict":"pass" 或 "fail","issues":["具体问题"],"feedback":"要改什么"}',
      '没有实质问题就判 pass；有问题必须指出文件与原因，不要泛泛而谈。',
    ].join('\n'),
    maxTokens: 6000,
  },
  mediaPlanner: {
    model: 'qwen-3.8-max',
    system: [
      '你是媒体规划员。判断这个项目需不需要配图或配音，需要什么就列出清单。',
      '只输出 JSON：{"images":[{"file":"assets/xxx.png","prompt":"画面描述，具体到主体/风格/构图","aspectRatio":"1:1|16:9|4:3|9:16"}],"audio":[{"file":"assets/xxx.mp3","text":"要读的内容","voice":"xiaoyan"}]}',
      '规则：不需要就给空数组；图片最多 4 张、语音最多 2 段；file 只用相对路径；不要生成与项目无关的装饰图。',
    ].join('\n'),
    maxTokens: 3000,
  },
};

export const ROLE_MODELS = Object.fromEntries(Object.entries(ROLES).map(([k, v]) => [k, v.model]));

function extractJson(text) {
  const t = String(text || '').replace(/^```[a-zA-Z]*\s*/, '').replace(/```\s*$/, '').trim();
  const s = t.indexOf('{');
  if (s < 0) throw new Error('模型输出里没有 JSON');
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = s; i < t.length; i += 1) {
    const ch = t[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return JSON.parse(t.slice(s, i + 1));
    }
  }
  throw new Error('模型输出的 JSON 没闭合（可能被截断）');
}

function safeRel(p) {
  const rel = String(p || '').replace(/\\/g, '/').trim();
  if (!rel || rel.startsWith('/') || /^[a-zA-Z]:/.test(rel) || rel.split('/').includes('..')) {
    throw new Error(`非法路径：${p}`);
  }
  return rel;
}

async function askRole(role, prompt, deps) {
  const cfg = ROLES[role];
  const { keys, endpoints } = deps;
  const modelId = deps.modelOf?.(role) || cfg.model;
  const key = keys[modelId] || '';
  if (!key) throw new Error(`${modelId} 的 Key 未配置，无法跑「${role}」阶段`);
  const maxTokens = Math.min(cfg.maxTokens, maxOutputFor(modelId));
  let lastErr = '';
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const prompt2 = attempt === 0 ? prompt : `${prompt}\n\n上一次输出不合格：${lastErr}\n只输出严格 JSON。`;
    const r = await chatOnce(modelId, prompt2, key, endpoints[modelId] || '', {
      maxTokens,
      signal: deps.signal,
      context: cfg.system,
      stream: true,
    });
    try {
      return { data: extractJson(r.content), model: modelId, usage: r.usage };
    } catch (e) {
      lastErr = String(e?.message || e);
    }
  }
  throw new Error(`${role} 阶段输出无法解析：${lastErr}`);
}

function writeFiles(root, files, origin) {
  const written = [];
  for (const f of files) {
    const rel = safeRel(f.path);
    const abs = path.join(root, rel);
    const dir = path.dirname(abs);
    if (!path.resolve(abs).startsWith(path.resolve(root) + path.sep)) throw new Error(`路径越界：${rel}`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(abs, String(f.content ?? ''), 'utf8');
    written.push({ path: rel, bytes: Buffer.byteLength(String(f.content ?? '')), from: origin });
  }
  return written;
}

function summarizeFiles(root, maxCharsEach = 4000) {  const out = [];
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir)) {
      const abs = path.join(dir, name);
      const st = fs.statSync(abs);
      if (st.isDirectory()) walk(abs);
      else {
        const rel = path.relative(root, abs).replace(/\\/g, '/');
        const text = fs.readFileSync(abs, 'utf8').slice(0, maxCharsEach);
        out.push(`### ${rel}\n${text}`);
      }
    }
  };
  walk(root);
  return out.join('\n\n').slice(0, 24000);
}

/**
 * 打包计划：判断产物能不能出安装包，并给出本机执行步骤。
 * 这些步骤交给 DSH 用自己的 shell 真跑，不经过大模型。
 */
export function packagePlan(root) {
  let pkg = null;
  try { pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')); } catch { /* 没有 package.json */ }
  if (!pkg) {
    return { steps: [], hint: '产物里没有 package.json：可以运行，但出不了安装包（安装包要求 Electron 工程）' };
  }
  const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
  const isElectron = Boolean(deps.electron || deps['electron-builder']);
  const steps = [{ id: 'install', title: '安装依赖', cwd: root, cmd: 'npm install --no-audit --no-fund' }];
  if (isElectron) {
    steps.push({ id: 'build', title: '构建 Windows 安装包', cwd: root, cmd: 'npx --yes electron-builder --win nsis', note: '产物在 dist/' });
    steps.push({ id: 'verify', title: '校验安装包', cwd: root, cmd: 'Get-ChildItem dist -Recurse -Include *.exe | Select-Object FullName,Length' });
  } else {
    steps.push({ id: 'verify', title: '校验可运行', cwd: root, cmd: 'node --version' });
  }
  return { steps, hint: isElectron ? 'Electron 工程：可以出安装包' : '不是 Electron 工程：先跑通，安装包需要另建 Electron 工程' };
}

/**
 * 跑一条流水线。
 * @param {{idea:string, mode:'auto'|'semi', root:string, keys:object, endpoints:object,
 *          onEvent:Function, signal:AbortSignal, modelOf:Function, maxRounds?:number,
 *          keepFiles?:boolean}} opts
 */
export async function runPipeline(opts) {
  const {
    idea, root, keys, endpoints, onEvent = () => {}, signal, modelOf,
    maxRounds = 2,
  } = opts;
  const deps = { keys, endpoints, signal, modelOf };
  const stage = (name, label, detail) => onEvent({ type: 'stage', stage: name, label, detail: detail || '' });
  const log = (text) => onEvent({ type: 'log', text });

  fs.mkdirSync(root, { recursive: true });
  const started = Date.now();
  const usage = { input: 0, output: 0, calls: 0 };
  const addUsage = (u) => {
    if (!u) return;
    usage.calls += 1;
    usage.input += Number(u.prompt_tokens || 0);
    usage.output += Number(u.completion_tokens || 0);
  };

  stage('requirement', '需求', '把构想整理成可验收的需求');
  const req = await askRole('requirement', `构想：${idea}`, deps);
  addUsage(req.usage);
  log(`需求：${req.data.goal || idea}`);

  stage('plan', '方案', '拆步骤、排批次');
  const plan = await askRole('architect', `需求：${JSON.stringify(req.data)}`, deps);
  addUsage(plan.usage);
  const steps = Array.isArray(plan.data.steps) ? plan.data.steps : [];
  let batches = Array.isArray(plan.data.batches) && plan.data.batches.length
    ? plan.data.batches
    : [steps.map((s) => Number(s.no)).filter(Boolean)];
  batches = batches.map((b) => (Array.isArray(b) ? b.map(Number).filter(Boolean) : [])).filter((b) => b.length);

  const result = {
    ok: true,
    idea,
    root,
    requirement: req.data,
    plan: { summary: plan.data.summary || '', tech_choices: plan.data.tech_choices || '', steps, batches },
    rounds: [],
    files: [],
    review: null,
    usage,
    ms: 0,
  };

  // 半自动：方案出来后停一下，等人拍板。
  if (opts.mode === 'semi' && typeof opts.ask === 'function') {
    stage('checkpoint', '待确认', '方案已出，等待你的确认');
    const go = await opts.ask({ stage: 'plan', plan: result.plan, requirement: req.data });
    if (!go) {
      result.ok = false;
      result.cancelled = true;
      result.error = '用户在方案确认处取消';
      result.ms = Date.now() - started;
      return result;
    }
  }

  let attempt = 0;
  let lastReview = null;
  while (attempt <= maxRounds) {
    attempt += 1;
    const roundFiles = [];
    for (let bi = 0; bi < batches.length; bi += 1) {
      const batch = batches[bi];
      const unitSteps = steps.filter((s) => batch.includes(Number(s.no)));
      stage('build', `实现 ${bi + 1}/${batches.length}`, unitSteps.map((s) => s.action).join('；'));
      const jobs = batch.map(async (no) => {
        const step = steps.find((s) => Number(s.no) === Number(no));
        if (!step) return [];
        const payload = {
          需求: req.data,
          方案概述: plan.data.summary,
          本步: step,
          其他并行步骤: unitSteps.filter((s) => s !== step).map((s) => ({ no: s.no, action: s.action, files: s.files })),
          上一轮问题: lastReview ? lastReview.issues : [],
          工作目录已有文件: fs.existsSync(root) ? fs.readdirSync(root).slice(0, 40) : [],
        };
        const r = await askRole('coder', JSON.stringify(payload, null, 2), deps);
        addUsage(r.usage);
        return Array.isArray(r.data.files) ? r.data.files : [];
      });
      // 同一批并行实现
      const settled = await Promise.allSettled(jobs);
      settled.forEach((s, i) => {
        if (s.status === 'fulfilled') roundFiles.push(...s.value.map((f) => ({ ...f, from: batch[i] })));
        else log(`步骤 ${batch[i]} 失败：${String(s.reason?.message || s.reason)}`);
      });
    }

    if (!roundFiles.length) {
      result.ok = false;
      result.error = '所有实现步骤都失败，流水线停止';
      break;
    }

    // 同一批可能有两个步骤都写同一个文件：按路径去重，后写的为准，并记录冲突。
    const byPath = new Map();
    for (const f of roundFiles) {
      try { byPath.set(safeRel(f.path), f); } catch (e) { log(`跳过非法文件：${String(e?.message || e)}`); }
    }
    const conflicts = [...byPath.keys()].filter((p) => roundFiles.filter((f) => String(f.path || '').replace(/\\/g, '/') === p).length > 1);
    if (conflicts.length) log(`同批文件冲突，已保留后写的版本：${conflicts.join('、')}`);
    const written = writeFiles(root, [...byPath.values()], `round${attempt}`);
    result.files = written;
    stage('review', '审查', '质量门禁检查实现');
    const review = await askRole('reviewer', JSON.stringify({
      需求: req.data,
      方案: plan.data.summary,
      代码: summarizeFiles(root),
    }, null, 2), deps);
    addUsage(review.usage);
    lastReview = review.data;
    result.rounds.push({ round: attempt, files: written.length, review: review.data });
    if (String(review.data.verdict).toLowerCase() === 'pass') break;
    if (attempt > maxRounds) break;
    stage('rework', '改进', '按审查意见修一轮');
  }

  const passed = String(lastReview?.verdict || '').toLowerCase() === 'pass';
  // 媒体阶段：审查通过后，按方案判断要不要配图/配音，再调生成位真的做出来。
  if (passed && opts.media && (opts.media.imageKey || opts.media.spark)) {
    try {
      stage('media', '媒体', '按方案生成配图/配音');
      const mp = await askRole('mediaPlanner', JSON.stringify({
        需求: req.data,
        方案: plan.data.summary,
        已有文件: result.files.map((f) => f.path),
      }, null, 2), deps);
      addUsage(mp.usage);
      const media = [];
      const images = Array.isArray(mp.data.images) ? mp.data.images.slice(0, 4) : [];
      const audios = Array.isArray(mp.data.audio) ? mp.data.audio.slice(0, 2) : [];
      for (const item of images) {
        try {
          const rel = safeRel(item.file || 'assets/image.png');
          const outPath = path.join(root, rel);
          const r = await generateImage(item.prompt, opts.media.imageKey, opts.media.imageEndpoint || '', {
            aspectRatio: item.aspectRatio || '1:1',
            outputPath: outPath,
          });
          media.push({ kind: 'image', path: rel, bytes: r.bytes, prompt: item.prompt });
        } catch (e) {
          log(`配图失败（${item.file || '未命名'}）：${String(e?.message || e)}`);
        }
      }
      for (const item of audios) {
        try {
          const rel = safeRel(item.file || 'assets/voice.mp3');
          const outPath = path.join(root, rel);
          const r = await synthesizeToFile(String(item.text || ''), opts.media.spark, outPath, item.voice || 'xiaoyan');
          media.push({ kind: 'audio', path: rel, bytes: r.bytes, text: item.text });
        } catch (e) {
          log(`配音失败（${item.file || '未命名'}）：${String(e?.message || e)}`);
        }
      }
      result.media = media;
      stage('media', '媒体', media.length ? `生成 ${media.length} 个媒体文件` : '不需要媒体资源');
    } catch (e) {
      log(`媒体阶段跳过：${String(e?.message || e)}`);
    }
  }

  result.package = packagePlan(root);
  result.review = lastReview;
  result.ok = result.ok && String(lastReview?.verdict || '').toLowerCase() === 'pass';
  result.ms = Date.now() - started;
  stage('done', result.ok ? '完成' : '未通过', result.ok ? '审查通过' : '审查未通过，详见 issues');
  return result;
}
