import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
const IAT_HOST = 'iat-api.xfyun.cn';
const TTS_HOST = 'tts-api.xfyun.cn';

function requireCredentials(c) {
  if (!c || !c.appid || !c.apikey || !c.apisecret) {
    throw new Error('讯飞三元组不完整：需要 APPID、APIKey、APISecret');
  }
}

function authUrl(host, pathname, apiKey, apiSecret) {
  const date = new Date().toUTCString();
  const origin = `host: ${host}\ndate: ${date}\nGET ${pathname} HTTP/1.1`;
  const signature = crypto.createHmac('sha256', apiSecret).update(origin).digest('base64');
  const authorization = Buffer.from(
    `api_key="${apiKey}", algorithm="hmac-sha256", headers="host date request-line", signature="${signature}"`,
  ).toString('base64');
  return `wss://${host}${pathname}?authorization=${encodeURIComponent(authorization)}&date=${encodeURIComponent(date)}&host=${encodeURIComponent(host)}`;
}

function toPcm16k(audioPath) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mmr-iat-'));
  const pcmPath = path.join(dir, 'audio.pcm');
  try {
    execFileSync(FFMPEG, [
      '-y', '-i', audioPath,
      '-ac', '1', '-ar', '16000',
      '-f', 's16le', '-acodec', 'pcm_s16le', pcmPath,
    ], { stdio: 'ignore', timeout: 120000, windowsHide: true });
    const buf = fs.readFileSync(pcmPath);
    if (!buf.length) throw new Error('音频解码后为空');
    return buf;
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

function iat(pcm, c) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(authUrl(IAT_HOST, '/v2/iat', c.apikey, c.apisecret));
    let text = '';
    let settled = false;
    const timer = setTimeout(() => finish(new Error('讯飞听写超时（60 秒）')), 60000);
    function finish(err, value) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { ws.close(); } catch { /* ignore */ }
      if (err) reject(err); else resolve(value);
    }
    ws.addEventListener('open', async () => {
      try {
        const frameSize = 1280; // 40ms @ 16k/16bit/mono
        let offset = 0;
        let seq = 0;
        while (offset < pcm.length) {
          const chunk = pcm.subarray(offset, Math.min(offset + frameSize, pcm.length));
          offset += chunk.length;
          const status = seq === 0 ? 0 : 1;
          const frame = seq === 0
            ? {
                common: { app_id: c.appid },
                business: { language: 'zh_cn', domain: 'iat', accent: 'mandarin', vad_eos: 3000 },
                data: { status, format: 'audio/L16;rate=16000', encoding: 'raw', audio: chunk.toString('base64') },
              }
            : { data: { status, format: 'audio/L16;rate=16000', encoding: 'raw', audio: chunk.toString('base64') } };
          ws.send(JSON.stringify(frame));
          seq += 1;
          await new Promise((r) => setTimeout(r, 40));
        }
        ws.send(JSON.stringify({ data: { status: 2, format: 'audio/L16;rate=16000', encoding: 'raw', audio: '' } }));
      } catch (e) {
        finish(e);
      }
    });
    ws.addEventListener('message', (ev) => {
      try {
        const msg = JSON.parse(String(ev.data));
        if (msg.code !== 0) {
          finish(new Error(`讯飞听写失败：${msg.code} ${msg.message || ''}`.trim()));
          return;
        }
        const r = msg.data && msg.data.result;
        if (r && Array.isArray(r.ws)) {
          text += r.ws.map((w) => (w.cw && w.cw[0] && w.cw[0].w) || '').join('');
        }
        if (msg.data && msg.data.status === 2) finish(null, text.trim());
      } catch (e) {
        finish(e);
      }
    });
    ws.addEventListener('error', () => finish(new Error('讯飞听写连接失败')));
    ws.addEventListener('close', () => {
      if (!settled) finish(null, text.trim());
    });
  });
}

export async function transcribeFile(audioPath, c) {
  requireCredentials(c);
  const resolved = path.resolve(String(audioPath || ''));
  if (!fs.existsSync(resolved)) throw new Error(`音频文件不存在：${resolved}`);
  const pcm = toPcm16k(resolved);
  const seconds = pcm.length / 32000;
  if (seconds > 58) throw new Error(`音频约 ${seconds.toFixed(1)} 秒，超过讯飞听写单次 60 秒上限，请先切段`);
  const text = await iat(pcm, c);
  return { ok: true, text, seconds: Math.round(seconds * 10) / 10, bytes: pcm.length };
}

function tts(text, c, voice) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(authUrl(TTS_HOST, '/v2/tts', c.apikey, c.apisecret));
    const chunks = [];
    let settled = false;
    const timer = setTimeout(() => finish(new Error('讯飞合成超时（60 秒）')), 60000);
    function finish(err, value) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { ws.close(); } catch { /* ignore */ }
      if (err) reject(err); else resolve(value);
    }
    ws.addEventListener('open', () => {
      ws.send(JSON.stringify({
        common: { app_id: c.appid },
        business: { aue: 'lame', sfl: 1, vcn: voice || 'xiaoyan', tte: 'UTF8', speed: 50, volume: 50, pitch: 50 },
        data: { status: 2, text: Buffer.from(String(text), 'utf8').toString('base64') },
      }));
    });
    ws.addEventListener('message', (ev) => {
      try {
        const msg = JSON.parse(String(ev.data));
        if (msg.code !== 0) {
          finish(new Error(`讯飞合成失败：${msg.code} ${msg.message || ''}`.trim()));
          return;
        }
        if (msg.data && msg.data.audio) chunks.push(Buffer.from(msg.data.audio, 'base64'));
        if (msg.data && msg.data.status === 2) finish(null, Buffer.concat(chunks));
      } catch (e) {
        finish(e);
      }
    });
    ws.addEventListener('error', () => finish(new Error('讯飞合成连接失败')));
    ws.addEventListener('close', () => {
      if (!settled) finish(null, Buffer.concat(chunks));
    });
  });
}

export async function synthesizeToFile(text, c, outputPath, voice) {
  requireCredentials(c);
  const t = String(text || '').trim();
  if (!t) throw new Error('要合成的文字为空');
  if (Buffer.byteLength(t, 'utf8') > 5000) throw new Error('文字超过 5000 字节，请分段合成');
  const audio = await tts(t, c, voice);
  if (!audio.length) throw new Error('讯飞没有返回音频数据');
  const out = path.resolve(String(outputPath || path.join(os.tmpdir(), `mmr-tts-${Date.now()}.mp3`)));
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, audio);
  return { ok: true, path: out, bytes: audio.length, text: t };
}
