import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const DEFAULT_BASE = 'https://api.minimaxi.com/v1/models';
const MODELS = new Set(['image-01']);
const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';

function imageEndpoint(endpoint) {
  const base = String(endpoint || DEFAULT_BASE).trim();
  if (/\/image_generation\/?$/.test(base)) return base;
  return base.replace(/\/models\/?$/, '/image_generation').replace(/\/+$/, '');
}

export async function generateImage(prompt, key, endpoint, opts = {}) {
  const text = String(prompt || '').trim();
  if (!text) throw new Error('图片提示词为空');
  if (!key) throw new Error('MiniMax API Key 未配置');
  const model = String(opts.model || 'image-01');
  if (!MODELS.has(model)) throw new Error(`暂不支持的 MiniMax 图片模型：${model}`);
  const aspect = String(opts.aspectRatio || '1:1');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 120000);
  try {
    const resp = await fetch(imageEndpoint(endpoint), {
      method: 'POST',
      headers: {
        authorization: `Bearer ${key}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({
        model,
        prompt: text,
        aspect_ratio: aspect,
        response_format: 'url',
        n: 1,
      }),
      signal: controller.signal,
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(`MiniMax HTTP ${resp.status}: ${data?.base_resp?.status_msg || ''}`.trim());
    if (data?.base_resp?.status_code && data.base_resp.status_code !== 0) {
      throw new Error(`MiniMax 失败：${data.base_resp.status_code} ${data.base_resp.status_msg || ''}`.trim());
    }
    const url = data?.data?.image_urls?.[0];
    if (!url) throw new Error('MiniMax 没有返回图片地址');
    const imgResp = await fetch(url, { signal: controller.signal });
    if (!imgResp.ok) throw new Error(`下载图片失败：HTTP ${imgResp.status}`);
    const buf = Buffer.from(await imgResp.arrayBuffer());
    const contentType = String(imgResp.headers.get('content-type') || '');
    const isPng = /image\/png/i.test(contentType);
    let out = path.resolve(String(opts.outputPath || path.join(process.env.MMR_DATA_DIR || '.data', 'media', `minimax-${Date.now()}.${isPng ? 'png' : 'jpeg'}`)));
    const ext = path.extname(out).toLowerCase();
    if (!ext) {
      out += isPng ? '.png' : '.jpeg';
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, buf);
    } else if ((ext === '.png') !== isPng) {
      fs.mkdirSync(path.dirname(out), { recursive: true });
      const tmp = `${out}.src`;
      fs.writeFileSync(tmp, buf);
      try {
        execFileSync(FFMPEG, ['-y', '-i', tmp, out], { stdio: 'ignore', timeout: 60000, windowsHide: true });
      } finally {
        try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
      }
    } else {
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, buf);
    }
    return {
      ok: true,
      path: out,
      url,
      bytes: fs.statSync(out).size,
      model,
      aspectRatio: aspect,
      format: isPng ? 'png' : 'jpeg',
      engine: 'minimax-image',
    };
  } finally {
    clearTimeout(timer);
  }
}
