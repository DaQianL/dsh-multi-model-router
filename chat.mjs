// maxOutput 为该模型单次输出的真实上限（按各家文档/接口实测）：
//   Kimi K3.1 Pro 1048576；GLM-5.3 131072；Qwen3.8-Max 131072；豆包 Seed2.1 Pro 262144。
// 未显式传 maxTokens 时直接用该模型的上限：这个插件的定位是跑超大型任务，不预留额度。
const TARGETS = {
  'kimi-k3.1-pro': {
    defaultBase: 'https://api.moonshot.cn/v1/models',
    defaultModel: 'kimi-k3.1-pro',
    temperature: 1,
    maxOutput: 1048576,
  },
  'glm-5.3': {
    defaultBase: 'https://open.bigmodel.cn/api/paas/v4/models',
    defaultModel: 'glm-5.3',
    temperature: 1,
    maxOutput: 131072,
  },
  'qwen-3.8-max': {
    defaultBase: 'https://dashscope.aliyuncs.com/compatible-mode/v1/models',
    defaultModel: 'qwen3.8-max',
    temperature: 0.3,
    maxOutput: 131072,
  },
  'doubao-seed-2.1': {
    defaultBase: 'https://ark.cn-beijing.volces.com/api/v3/models',
    defaultModel: 'doubao-seed-2-1-pro-260915',
    temperature: 0.3,
    maxOutput: 262144,
  },
};

export function maxOutputFor(modelId) {
  return TARGETS[modelId]?.maxOutput || 131072;
}

// 超时策略：心跳式，只管「有没有在干活」，不管「干了多久」。
//   - 流式调用只要还在往回转数据（正文、推理、甚至 ping 注释），就一直续命；
//     连续 IDLE 毫秒没有任何新数据，才判定卡死并中断。
//   - IDLE 是自适应的：基础 60 秒，输入越长预填充越慢，每 1000 输入 token 多给 2 秒，
//     上限 15 分钟。这样十万 token 的输入给到 260 秒，小请求还是 60 秒。
//   - 默认不设绝对上限：不卡死就一直跑。需要强制刹车时，用 MMR_MAX_CALL_MS 另配。
//   - 非流式（流式失败时的兜底）没有心跳，只能靠 MMR_MAX_CALL_MS（默认 0 = 不限）。
const IDLE_BASE_MS = Math.max(5000, Number(process.env.MMR_IDLE_MS) || 60000);
const IDLE_CAP_MS = Math.max(IDLE_BASE_MS, Number(process.env.MMR_IDLE_MAX_MS) || 900000);
const IDLE_PER_KTOK_MS = 2000;
const MAX_CALL_MS = Math.max(0, Number(process.env.MMR_MAX_CALL_MS) || 0);

/** 本次调用的空闲阈值：基础值 + 输入规模补偿，封顶。 */
export function idleTimeoutFor(prompt, context) {
  const tokens = inputTokens(prompt) + inputTokens(context);
  const extra = Math.floor(tokens / 1000) * IDLE_PER_KTOK_MS;
  return Math.max(IDLE_BASE_MS, Math.min(IDLE_CAP_MS, IDLE_BASE_MS + extra));
}

export function timeoutPolicy() {
  return { idleBaseMs: IDLE_BASE_MS, idleCapMs: IDLE_CAP_MS, maxCallMs: MAX_CALL_MS };
}

export function outputLimitInfo() {
  return Object.fromEntries(Object.entries(TARGETS).map(([id, t]) => [id, t.maxOutput]));
}

function chatEndpoint(base) {
  const b = String(base || '').trim();
  if (/\/chat\/completions\/?$/.test(b)) return b;
  return b.replace(/\/models\/?$/, '/chat/completions').replace(/\/+$/, '');
}

function approxTokens(text) {
  return Math.max(1, Math.ceil(String(text || '').length / 4));
}

/** 输入规模估算：中文一字≈一 token，英文四字符≈一 token，用于自适应空闲阈值。 */
function inputTokens(text) {
  const s = String(text || '');
  if (!s) return 0;
  let cjk = 0;
  for (const ch of s) {
    const c = ch.codePointAt(0);
    if ((c >= 0x3000 && c <= 0x9fff) || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xff00 && c <= 0xffef)) cjk += 1;
  }
  return cjk + Math.ceil((s.length - cjk) / 4);
}

function normalizeMessage(data, model) {
  const choice = data?.choices?.[0] || {};
  const content = String(choice?.message?.content || '').trim();
  const reasoning = String(choice?.message?.reasoning_content || choice?.message?.reasoning || '').trim();
  return {
    model: data?.model || model,
    content,
    reasoning: reasoning || undefined,
    usage: data?.usage || null,
    finishReason: choice?.finish_reason || null,
  };
}

async function chatNonStream(url, key, body, signal, model) {
  const resp = await fetch(url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${key}`,
      'content-type': 'application/json',
      accept: 'application/json',
    },
    body: JSON.stringify(body),
    signal,
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    const msg = data?.error?.message || data?.message || `HTTP ${resp.status}`;
    throw new Error(msg);
  }
  return normalizeMessage(data, model);
}

async function chatStream(url, key, body, signal, model, onDelta, onActivity) {
  const resp = await fetch(url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${key}`,
      'content-type': 'application/json',
      accept: 'text/event-stream',
    },
    body: JSON.stringify({ ...body, stream: true }),
    signal,
  });
  if (!resp.ok) {
    const text = await resp.text().catch(() => '');
    let msg = `HTTP ${resp.status}`;
    try { const d = JSON.parse(text); msg = d?.error?.message || d?.message || msg; } catch { /* ignore */ }
    throw new Error(msg);
  }
  const contentType = String(resp.headers.get('content-type') || '');
  if (!contentType.includes('event-stream')) {
    const data = await resp.json().catch(() => ({}));
    return normalizeMessage(data, model);
  }

  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let content = '';
  let reasoning = '';
  let usage = null;
  let finishReason = null;
  let modelName = model;
  const started = Date.now();
  let emitted = 0;

  const handleData = (raw) => {
    const value = String(raw || '').trim();
    if (!value || value === '[DONE]') return;
    let data;
    try { data = JSON.parse(value); } catch { return; }
    if (data.model) modelName = data.model;
    if (data.usage) usage = data.usage;
    const choice = data?.choices?.[0] || {};
    if (choice.finish_reason) finishReason = choice.finish_reason;
    const delta = choice?.delta || {};
    const c = typeof delta.content === 'string' ? delta.content : '';
    const r = typeof delta.reasoning_content === 'string' ? delta.reasoning_content
      : typeof delta.reasoning === 'string' ? delta.reasoning : '';
    if (c) content += c;
    if (r) reasoning += r;
    if ((c || r) && typeof onDelta === 'function') {
      emitted += 1;
      try { onDelta({ content: c, reasoning: r, elapsedMs: Date.now() - started }); } catch { /* ignore */ }
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value && value.length && typeof onActivity === 'function') {
      try { onActivity(); } catch { /* ignore */ }
    }
    buffer += decoder.decode(value, { stream: true });
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).replace(/\r$/, '');
      buffer = buffer.slice(index + 1);
      if (line.startsWith('data:')) handleData(line.slice(5));
    }
  }
  if (buffer.startsWith('data:')) handleData(buffer.slice(5));

  const finalContent = content.trim();
  const finalReasoning = reasoning.trim();
  if (!usage) {
    usage = {
      prompt_tokens: approxTokens(JSON.stringify(body.messages || [])),
      completion_tokens: approxTokens(finalContent + finalReasoning),
      total_tokens: approxTokens(JSON.stringify(body.messages || [])) + approxTokens(finalContent + finalReasoning),
      estimated: true,
    };
  }
  return {
    model: modelName,
    content: finalContent,
    reasoning: finalReasoning || undefined,
    usage,
    finishReason,
    emitted,
  };
}

export async function chatOnce(modelId, prompt, key, endpoint, opts = {}) {
  const target = TARGETS[modelId];
  if (!target) throw new Error(`暂不支持的对话模型：${modelId}`);
  if (!key) throw new Error(`${modelId} 的 API Key 未配置`);
  const text = String(prompt || '').trim();
  if (!text) throw new Error('对话内容为空');
  const model = String(opts.model || target.defaultModel);
  const requested = Number(opts.maxTokens);
  const maxTokens = Math.max(64, Math.min(target.maxOutput, Number.isFinite(requested) && requested > 0 ? requested : target.maxOutput));
  const context = String(opts.context || '').trim();
  const messages = context
    ? [{ role: 'system', content: context }, { role: 'user', content: text }]
    : [{ role: 'user', content: text }];
  const body = {
    model,
    messages,
    max_tokens: maxTokens,
    temperature: target.temperature ?? 0.3,
  };
  const url = chatEndpoint(endpoint || target.defaultBase);
  const controller = new AbortController();
  const streaming = opts.stream !== false;
  const idleMs = idleTimeoutFor(text, context);
  let idleTimer = null;
  let abortReason = '';
  const started = Date.now();
  // 绝对上限默认关闭（0 = 不限）：只要还在出数据就一直跑。
  const hardTimer = MAX_CALL_MS > 0
    ? setTimeout(() => {
      abortReason = 'max';
      controller.abort();
    }, MAX_CALL_MS)
    : null;
  // 心跳续命：每收到一段数据就把空闲计时清零。
  const touch = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      abortReason = 'idle';
      controller.abort();
    }, idleMs);
  };
  if (streaming) touch();
  const onAbort = () => controller.abort();
  if (opts.signal) {
    if (opts.signal.aborted) controller.abort();
    else opts.signal.addEventListener('abort', onAbort, { once: true });
  }
  const timeoutError = () => {
    const secs = Math.round((Date.now() - started) / 1000);
    if (abortReason === 'idle') {
      return new Error(`${modelId} 连续 ${Math.round(idleMs / 1000)} 秒没有任何新数据，判定连接卡死（本次输入较大，已按规模放宽；实际等待 ${secs} 秒）；已中断。`);
    }
    return new Error(`${modelId} 单次调用超过 MMR_MAX_CALL_MS 设定的绝对值 ${Math.round(MAX_CALL_MS / 1000)} 秒（仍在输出），已按配置中断；不想被切就把 MMR_MAX_CALL_MS 设为 0。`);
  };
  try {
    let result;
    if (!streaming) {
      result = await chatNonStream(url, key, body, controller.signal, model);
    } else {
      try {
        result = await chatStream(url, key, body, controller.signal, model, opts.onDelta, touch);
      } catch (e) {
        if (abortReason) throw timeoutError();
        if (opts._fallback) throw e;
        result = await chatNonStream(url, key, body, controller.signal, model);
      }
    }
    if (!result.content) {
      if (result.finishReason === 'length') {
        throw new Error(`${modelId} 只返回了推理过程，输出额度被推理用光（本次 max_tokens=${maxTokens}，该模型最高 ${target.maxOutput}）；请加大 maxTokens 或换非推理模型`);
      }
      throw new Error(`${modelId} 返回空内容`);
    }
    return {
      ok: true,
      model: result.model || model,
      content: result.content,
      reasoning: result.reasoning,
      usage: result.usage,
      maxTokens,
      maxOutput: target.maxOutput,
      idleMs,
      elapsedMs: Date.now() - started,
      engine: `chat:${modelId}`,
      streamed: streaming,
    };
  } catch (e) {
    if (abortReason && !opts.signal?.aborted) throw timeoutError();
    throw e;
  } finally {
    clearTimeout(hardTimer);
    if (idleTimer) clearTimeout(idleTimer);
    if (opts.signal) opts.signal.removeEventListener('abort', onAbort);
  }
}
