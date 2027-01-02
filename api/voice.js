// Aviqo Voice (text to speech, Cartesia). The API key stays on the server.
// GET  /api/voice  -> voice list
// POST /api/voice  { text, voiceId, language } -> { audio, cost, credits }
// Price: 1 Aviqo credit per 200 characters. Needs sign-in.
import { createHmac, timingSafeEqual } from 'node:crypto';

export const config = { maxDuration: 60 };

const API = 'https://api.cartesia.ai';
const VERSION = '2026-03-01';
const MODEL = (process.env.CARTESIA_MODEL || '').trim() || 'sonic-3.5';
const MAX_TEXT = 1000;
// Preview sentence for each supported language.
const SAMPLES = {
  hi: 'नमस्ते, मैं आपकी आवाज़ बन सकता हूँ।', en: 'Hello, this is how I sound.', pa: 'ਸਤ ਸ੍ਰੀ ਅਕਾਲ, ਇਹ ਮੇਰੀ ਆਵਾਜ਼ ਹੈ।', bn: 'নমস্কার, এটা আমার কণ্ঠ।',
  ta: 'வணக்கம், இது என் குரல்.', te: 'నమస్కారం, ఇది నా గొంతు.', mr: 'नमस्कार, हा माझा आवाज आहे.', gu: 'નમસ્તે, આ મારો અવાજ છે.',
  kn: 'ನಮಸ್ಕಾರ, ಇದು ನನ್ನ ಧ್ವನಿ.', ml: 'നമസ്കാരം, ഇതാണ് എന്റെ ശബ്ദം.', es: 'Hola, así suena mi voz.', fr: 'Bonjour, voici ma voix.',
  de: 'Hallo, so klingt meine Stimme.', it: 'Ciao, questa è la mia voce.', pt: 'Olá, esta é a minha voz.', ru: 'Здравствуйте, это мой голос.',
  ar: 'مرحبا، هذا هو صوتي.', ja: 'こんにちは、これが私の声です。', ko: '안녕하세요, 제 목소리입니다.', zh: '你好，这是我的声音。'
};
const LANGS = Object.keys(SAMPLES);
const mp3 = (voice, text, language) => ({
  method: 'POST',
  body: JSON.stringify({ model_id: MODEL, transcript: text, voice: { mode: 'id', id: voice }, language, output_format: { container: 'mp3', sample_rate: 44100, bit_rate: 128000 } })
});
const FREE_CREDITS = 10;

const ALLOWED_ORIGINS = [
  'https://synaptron-ai.vercel.app'
];

function setCors(req, res) {
  const origin = req.headers.origin;
  if (origin && ALLOWED_ORIGINS.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

// ---- Upstash Redis (same store and key style as api/chat.js) ----
async function redisCmd(cmd) {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) throw new Error('Credits store is not configured');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(cmd),
      signal: controller.signal
    });
    const d = await r.json().catch(() => null);
    if (!r.ok || !d || d.error) throw new Error('Credits store error');
    return d.result;
  } finally {
    clearTimeout(timer);
  }
}

// Email proven by Google sign-in (signed cookie set by /api/me). An email sent by the browser is never trusted.
function loginEmail(req) {
  const secret = String(process.env.SESSION_SECRET || '').trim().replace(/^["']+|["']+$/g, '').trim();
  const m = /(?:^|;\s*)aviqo_login=([\w-]+)\.([\w-]+)/.exec((req.headers && req.headers.cookie) || '');
  if (!secret || !m) return null;
  const ok = createHmac('sha256', secret).update(m[1]).digest('base64url');
  if (m[2].length !== ok.length || !timingSafeEqual(Buffer.from(m[2]), Buffer.from(ok))) return null;
  try { const o = JSON.parse(Buffer.from(m[1], 'base64url').toString()); return o.exp > Date.now() ? String(o.e).toLowerCase() : null; } catch (e) { return null; }
}

function creditKeyFor(req, ip) {
  const email = loginEmail(req);
  if (email) return { id: email, key: 'credits:' + email };
  return { id: null, key: 'credits:ip:' + ip };
}

// Same plan rules, keys and daily limit as api/chat.js
const PLAN_CREDITS = { basic: 500, pro: 2000, lifetime: 3000 };
const MONTH_MS = 30 * 24 * 3600000;
const DAY_CAP = { basic: 100, pro: 500 };
const CAP_PAUSE_MS = 5 * 3600000;

async function getPlan(id) {
  if (!id) return null;
  const v = await redisCmd(['GET', 'plan:' + id]);
  if (!v) return null;
  if (v === 'paid') return { tier: 'manual' };
  try {
    const p = JSON.parse(v);
    return PLAN_CREDITS[p.tier] && !(p.until && Date.now() >= p.until) ? p : null;
  } catch (e) { return null; }
}

function planUsedKey(id, plan) {
  return 'planused:' + id + ':' + (plan.start || 0) + ':' + Math.floor((Date.now() - (plan.start || 0)) / MONTH_MS);
}

async function planLeft(id, plan) {
  if (!PLAN_CREDITS[plan.tier]) return Infinity;
  return PLAN_CREDITS[plan.tier] - (Number(await redisCmd(['GET', planUsedKey(id, plan)])) || 0);
}

// Counts towards the daily limit. Returns 0 if allowed, or the milliseconds left in the 5-hour pause.
async function dailyCapWait(id, tier, cost) {
  const limit = DAY_CAP[tier];
  if (!limit) return 0;
  const left = Number(await redisCmd(['PTTL', 'daylock:' + id]));
  if (left > 0) return left;
  const used = Number(await redisCmd(['INCRBYFLOAT', 'dayused:' + id, String(cost)]));
  if (used <= cost) await redisCmd(['PEXPIRE', 'dayused:' + id, String(24 * 3600000)]);
  if (used < limit) return 0;
  await redisCmd(['SET', 'daylock:' + id, '1', 'PX', String(CAP_PAUSE_MS)]);
  await redisCmd(['DEL', 'dayused:' + id]);
  return used > limit ? CAP_PAUSE_MS : 0;
}

// Takes plan credits. Returns { wait } if paused, { empty: true } if the month is used up, else { key, left }.
async function chargePlan(id, plan, cost) {
  if (!PLAN_CREDITS[plan.tier]) return { key: null, left: null };
  if ((await planLeft(id, plan)) < cost) return { empty: true };
  const wait = await dailyCapWait(id, plan.tier, cost);
  if (wait) return { wait };
  const key = planUsedKey(id, plan);
  const used = Number(await redisCmd(['INCRBYFLOAT', key, String(cost)]));
  await redisCmd(['EXPIRE', key, String(40 * 24 * 3600)]);
  return { key, left: Math.max(0, PLAN_CREDITS[plan.tier] - used) };
}

function capMessage(ms) {
  const mins = Math.ceil(ms / 60000);
  const time = mins >= 60 ? Math.floor(mins / 60) + ' ghante ' + (mins % 60) + ' minute' : mins + ' minute';
  return 'Aaj ki limit poori ho gayi. ' + time + ' baad dobara try karein. (Daily limit reached.)';
}
const PLAN_EMPTY = 'You have used this month\'s plan credits. They renew with your next plan month.';

async function getCredits(key) {
  await redisCmd(['SETNX', key, String(FREE_CREDITS)]);
  return Number(await redisCmd(['GET', key])) || 0;
}

// Returns the new balance, or null if there are not enough credits.
async function spendCredits(key, cost) {
  await getCredits(key);
  const left = Number(await redisCmd(['INCRBYFLOAT', key, String(-cost)]));
  if (left < 0) {
    await redisCmd(['INCRBYFLOAT', key, String(cost)]);
    return null;
  }
  return left;
}

async function refundCredits(key, cost) {
  try { await redisCmd(['INCRBYFLOAT', key, String(key.startsWith('planused:') ? -cost : cost)]); } catch (e) { console.error('Refund failed'); }
}

async function cartesia(path, key, init = {}) {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), 40000);
  try {
    const r = await fetch(API + path, { ...init, signal: c.signal, headers: { Authorization: 'Bearer ' + key, 'Cartesia-Version': VERSION, 'Content-Type': 'application/json' } });
    if (!r.ok) {
      console.error('Cartesia error', r.status, (await r.text().catch(() => '')).slice(0, 300));
      return { ok: false, status: r.status };
    }
    return { ok: true, data: path.startsWith('/voices') ? await r.json() : Buffer.from(await r.arrayBuffer()) };
  } catch (e) {
    console.error('Cartesia request failed', e && e.name);
    return { ok: false, status: 504 };
  } finally {
    clearTimeout(t);
  }
}

export default async function handler(req, res) {
  setCors(req, res);
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') return res.status(204).end();
  const key = (process.env.CARTESIA_API_KEY || '').trim();
  if (!key) return res.status(503).json({ error: 'Voice is not set up yet. Add CARTESIA_API_KEY in Vercel and redeploy.' });

  if (req.method === 'GET') {
    const id = String((req.query && req.query.preview) || '');
    if (id) {
      // Each sample is generated once and then served from Redis, so replays cost nothing.
      const lang = String(req.query.language || '');
      if (!loginEmail(req)) return res.status(401).json({ error: 'Voice sunne ke liye Google se sign in karein.' });
      if (!/^[\w-]{10,60}$/.test(id) || !SAMPLES[lang]) return res.status(400).json({ error: 'Invalid voice.' });
      const cacheKey = 'voicesample:' + id + ':' + lang;
      try {
        let b64 = await redisCmd(['GET', cacheKey]);
        if (!b64) {
          const s = await cartesia('/tts/bytes', key, mp3(id, SAMPLES[lang], lang));
          if (!s.ok) return res.status(502).json({ error: 'Preview nahi ban paya.' });
          b64 = s.data.toString('base64');
          await redisCmd(['SET', cacheKey, b64]);
        }
        return res.status(200).json({ audio: 'data:audio/mpeg;base64,' + b64 });
      } catch (e) {
        console.error('Preview failed', e && e.message);
        return res.status(503).json({ error: 'Preview abhi available nahi hai.' });
      }
    }
    const all = [];
    let after = '';
    for (let page = 0; page < 10; page++) {
      const r = await cartesia('/voices?limit=100' + (after ? '&starting_after=' + encodeURIComponent(after) : ''), key);
      if (!r.ok) break;
      const list = Array.isArray(r.data) ? r.data : r.data.data || [];
      list.forEach((v) => { if (SAMPLES[v.language]) all.push({ id: v.id, name: v.name, language: v.language, gender: v.gender, description: v.description }); });
      if (!r.data.has_more || !list.length) break;
      after = list[list.length - 1].id;
    }
    if (!all.length) return res.status(502).json({ error: 'Could not load voices.' });
    return res.status(200).json({ voices: all });
  }
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const b = req.body || {};
  const text = String(b.text || '').trim();
  const voiceId = String(b.voiceId || '');
  const language = LANGS.includes(b.language) ? b.language : 'en';
  if (!text) return res.status(400).json({ error: 'Write some text first.' });
  if (text.length > MAX_TEXT) return res.status(400).json({ error: 'Text can be up to ' + MAX_TEXT + ' characters.' });
  if (!/^[\w-]{10,60}$/.test(voiceId)) return res.status(400).json({ error: 'Choose a voice.' });

  const email = loginEmail(req);
  if (!email) return res.status(401).json({ error: 'Please sign in with Google to create voice.' });
  const who = creditKeyFor(req, '');
  const cost = Math.ceil(text.length / 200);

  // Voice costs real money, so nothing is generated if credits cannot be checked.
  let chargeKey = null;
  let credits = null;
  try {
    const plan = await getPlan(who.id);
    if (plan) {
      const c = await chargePlan(who.id, plan, cost);
      if (c.wait) return res.status(429).json({ error: capMessage(c.wait) });
      if (c.empty) return res.status(402).json({ error: PLAN_EMPTY });
      chargeKey = c.key;
      credits = c.left;
    } else {
      credits = await spendCredits(who.key, cost);
      if (credits === null) return res.status(402).json({ error: 'Not enough credits (this needs ' + cost + ').' });
      chargeKey = who.key;
    }
  } catch (e) {
    console.error('Credits store unavailable', e && e.message);
    return res.status(503).json({ error: 'Credits could not be checked. Try again shortly.' });
  }

  const r = await cartesia('/tts/bytes', key, mp3(voiceId, text, language));
  if (!r.ok) {
    if (chargeKey) await refundCredits(chargeKey, cost);
    return res.status(502).json({ error: 'Voice could not be created. Your credits were not used.' });
  }
  return res.status(200).json({ audio: 'data:audio/mpeg;base64,' + r.data.toString('base64'), cost, credits });
}
