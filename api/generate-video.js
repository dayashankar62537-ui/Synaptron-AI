// api/generate-video.js: real text-to-video for Aviqo AI.
//
// How it works
//   POST { prompt, aspect:'16:9'|'9:16', seconds:2-8, jobId?, user:{email} }
//   - 200 + video/mp4   the finished video (streamed, so the 4.5 MB response limit does not apply)
//   - 202 { pending, jobId }   still being made: the browser asks again with the same jobId
//   - 4xx/5xx { error }  nothing was charged
//   One Vercel call can run at most ~60 s, a video can take longer, so the browser repeats the call
//   (same prompt, same seed) until the video is ready. Pollinations keeps working on / caching the
//   same request, so the repeat usually returns quickly.
//   GET returns the settings (enabled, cost, limits) so the page can show the right text.
//
// Env (Vercel):
//   POLLINATIONS_API_KEY            same sk_ key as the images (required)
//   POLLINATIONS_VIDEO_MODEL        optional, one model or a comma list tried in order. Default: seedance,wan,veo
//   VIDEO_CREDITS                   credits per video for free users (default 8)
//   VIDEO_DAILY_LIMIT               free videos per day (default 2)
//   VIDEO_PAID_DAILY_LIMIT          paid users, per day (default 20)
//   VIDEO_MAX_SECONDS               longest clip (default 8)
//   UPSTASH_REDIS_REST_URL / _TOKEN same store as chat and images (credits, plans)
//
// Money rules: credits are charged ONCE, only after the video really exists, and never twice for the
// same jobId. If the credits store is down the video is still made and nothing is charged.

import { randomBytes } from "node:crypto";

export const config = { maxDuration: 60 };


const envNum = (name, def, min, max) => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= min && n <= max ? Math.round(n) : def;
};
const MAX_PROMPT = 500;
const BUDGET_MS = envNum('VIDEO_BUDGET_MS', 52000, 1000, 56000);   // one call, leaves room under maxDuration
const VIDEO_COST = envNum('VIDEO_CREDITS', 8, 1, 100);
const DAILY_LIMIT = envNum('VIDEO_DAILY_LIMIT', 2, 1, 50);
const PAID_DAILY_LIMIT = envNum('VIDEO_PAID_DAILY_LIMIT', 20, 1, 500);
const MAX_SECONDS = envNum('VIDEO_MAX_SECONDS', 8, 2, 15);
const DEFAULT_SECONDS = 5;
const FREE_CREDITS = 10;
const MODELS = (process.env.POLLINATIONS_VIDEO_MODEL || 'seedance,wan,veo').split(',').map((m) => m.trim()).filter(Boolean);
const ASPECTS = ['16:9', '9:16'];

const ALLOWED_ORIGINS = ['https://synaptron-ai.vercel.app'];
function setCors(req, res) {
  const origin = req.headers.origin;
  if (origin && ALLOWED_ORIGINS.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Expose-Headers', 'X-Job-Id, X-Credits-Left, X-Video-Model');
}

// ---- Upstash Redis (same store and key style as api/chat.js and api/generate-image.js) ----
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

function creditKeyFor(user, ip) {
  const email = user && typeof user.email === 'string' ? user.email.trim().toLowerCase() : '';
  if (email.length <= 200 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { id: email, key: 'credits:' + email };
  return { id: null, key: 'credits:ip:' + ip };
}
async function isPaid(id) {
  if (!id) return false;
  return (await redisCmd(['GET', 'plan:' + id])) === 'paid';
}
async function getCredits(key) {
  await redisCmd(['SETNX', key, String(FREE_CREDITS)]);
  return Number(await redisCmd(['GET', key])) || 0;
}
// Returns the new balance, or null if there are not enough credits.
async function spendCredits(key, cost) {
  await getCredits(key);
  const left = Number(await redisCmd(['DECRBY', key, String(cost)]));
  if (left < 0) { await redisCmd(['INCRBY', key, String(cost)]); return null; }
  return left;
}
async function refundCredits(key, cost) {
  try { await redisCmd(['INCRBY', key, String(cost)]); } catch (e) { console.error('Refund failed'); }
}
const dayKeyFor = (id) => 'vidday:' + id + ':' + new Date().toISOString().slice(0, 10);
async function videosToday(id) { return Number(await redisCmd(['GET', dayKeyFor(id)])) || 0; }
async function countVideo(id) {
  const k = dayKeyFor(id);
  const n = Number(await redisCmd(['INCR', k]));
  if (n === 1) await redisCmd(['EXPIRE', k, '90000']);
}

// ---- helpers ----
const JOB_RE = /^[a-f0-9]{16}$/;
const seedFor = (jobId) => parseInt(jobId.slice(0, 8), 16) % 2147483647;   // same job = same request = same video
const snapVeo = (s) => [4, 6, 8].reduce((a, b) => (Math.abs(b - s) < Math.abs(a - s) ? b : a));

function capabilities(key) {
  return {
    enabled: !!(key && key.startsWith('sk_')),
    cost: VIDEO_COST,
    dailyLimit: DAILY_LIMIT,
    aspects: ASPECTS,
    defaultSeconds: DEFAULT_SECONDS,
    maxSeconds: MAX_SECONDS,
    models: MODELS
  };
}

// Asks Pollinations for the video. Tries each model until one accepts the request (4xx = not accepted).
// Resolves { ok:true, response, model } | { ok:false, status, message } | { pending:true } (ran out of time)
async function requestVideo(key, prompt, aspect, seconds, jobId, deadline) {
  const seed = seedFor(jobId);
  const scrub = (t) => String(t || '').split(key).join('[hidden]');
  let last = { status: 502, message: 'The video service did not answer.' };
  for (const model of MODELS) {
    const left = deadline - Date.now();
    if (left < 3000) return { pending: true };
    const secs = /^veo/i.test(model) ? snapVeo(seconds) : seconds;
    const params = new URLSearchParams({ model, duration: String(secs), aspectRatio: aspect, seed: String(seed) });
    const url = 'https://gen.pollinations.ai/video/' + encodeURIComponent(prompt) + '?' + params;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), left);
    try {
      const r = await fetch(url, { headers: { 'Authorization': 'Bearer ' + key }, signal: controller.signal });
      const type = (r.headers.get('content-type') || '').split(';')[0];
      if (r.ok && type.startsWith('video/')) { clearTimeout(timer); return { ok: true, response: r, model, clear: () => {} }; }
      const text = (await r.text().catch(() => '')).slice(0, 300);
      last = { status: r.ok ? 502 : r.status, message: scrub('Pollinations HTTP ' + r.status + ': ' + text) };
      clearTimeout(timer);
      if (r.status === 400 || r.status === 404 || r.status === 422) continue;   // this model does not take the request: try the next one
      return { ok: false, ...last };
    } catch (err) {
      clearTimeout(timer);
      if (err && err.name === 'AbortError') return { pending: true };
      last = { status: 503, message: 'Could not reach the video service. Please try again.' };
      return { ok: false, ...last };
    }
  }
  return { ok: false, ...last };
}

async function handleVideo(req, res, state) {
  setCors(req, res);
  const key = (process.env.POLLINATIONS_API_KEY || '').trim();
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method === 'GET') return res.status(200).json(capabilities(key));
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  if (!key.startsWith('sk_')) {
    console.error('Video not configured: POLLINATIONS_API_KEY missing or not an sk_ key');
    return res.status(500).json({ error: 'Video creation is not set up on this server yet.', code: 'not_configured' });
  }

  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) { body = null; } }
  body = body && typeof body === 'object' ? body : {};
  const prompt = typeof body.prompt === 'string' ? body.prompt.replace(/\s+/g, ' ').trim() : '';
  if (!prompt) return res.status(400).json({ error: 'Please describe the video you want.' });
  if (prompt.length > MAX_PROMPT) return res.status(400).json({ error: 'The video description is too long. Keep it under 500 characters.' });
  const aspect = ASPECTS.includes(body.aspect) ? body.aspect : '16:9';
  const seconds = Math.min(MAX_SECONDS, Math.max(2, Math.round(Number(body.seconds)) || DEFAULT_SECONDS));
  const resumed = typeof body.jobId === 'string' && JOB_RE.test(body.jobId);
  const jobId = resumed ? body.jobId : randomBytes(8).toString('hex');

  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
  const who = creditKeyFor(body.user, ip);

  // ---- First call only: daily limit and enough credits (fail open if the store is down) ----
  let paid = false;
  try {
    paid = await isPaid(who.id);
    if (!resumed) {
      if (who.id && (await videosToday(who.id)) >= (paid ? PAID_DAILY_LIMIT : DAILY_LIMIT)) {
        return res.status(402).json({
          error: paid ? 'You reached today\'s video limit. Please try again tomorrow.' : 'You used your ' + DAILY_LIMIT + ' free videos for today. Upgrade to a paid plan to make more.',
          upgrade: !paid
        });
      }
      if (!paid && (await getCredits(who.key)) < VIDEO_COST) {
        return res.status(402).json({ error: 'You do not have enough credits for a video (it costs ' + VIDEO_COST + '). Upgrade to a paid plan to keep creating.', credits: 0, upgrade: true });
      }
    }
  } catch (e) {
    console.error('Credits store unavailable, allowing video', e && e.message);
  }

  const deadline = Date.now() + BUDGET_MS;
  const result = await requestVideo(key, prompt, aspect, seconds, jobId, deadline);

  if (result.pending) return res.status(202).json({ pending: true, jobId });
  if (!result.ok) {
    console.error('Video provider failed', JSON.stringify({ status: result.status, message: result.message, models: MODELS, seconds, aspect }));
    const status = result.status === 429 ? 429 : 502;
    return res.status(status).json({
      error: result.status === 429 ? 'The video service is busy. Please try again in a minute.' : 'The video could not be created: ' + String(result.message || '').slice(0, 200),
      code: result.status === 429 ? 'rate_limited' : 'provider_error'
    });
  }

  // ---- The video exists: charge once for this jobId ----
  let left = null;
  try {
    const first = (await redisCmd(['SET', 'vcharged:' + jobId, '1', 'NX', 'EX', '7200'])) === 'OK';
    state.jobId = jobId;
    if (first) {
      state.claimed = true;
      if (!paid) {
        left = await spendCredits(who.key, VIDEO_COST);   // null = balance changed meanwhile: the video is still delivered
        if (left !== null) { state.charged = true; state.key = who.key; }
      }
      if (who.id) { try { await countVideo(who.id); } catch (e) { console.error('Daily video count failed'); } }
    } else if (!paid) {
      left = Number(await redisCmd(['GET', who.key]));
    }
  } catch (e) {
    console.error('Credits store unavailable while charging a video', e && e.message);
  }

  // ---- Stream the file to the browser ----
  const r = result.response;
  const type = (r.headers.get('content-type') || 'video/mp4').split(';')[0];
  res.status(200);
  res.setHeader('Content-Type', type);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Job-Id', jobId);
  res.setHeader('X-Video-Model', result.model);
  if (left !== null && Number.isFinite(left)) res.setHeader('X-Credits-Left', String(left));
  const len = r.headers.get('content-length');
  if (len && /^\d+$/.test(len)) res.setHeader('Content-Length', len);
  if (!r.body) {
    const buf = Buffer.from(await r.arrayBuffer());
    res.setHeader('Content-Length', String(buf.length));
    return res.end(buf);
  }
  const reader = r.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!res.write(value)) await new Promise((resolve) => res.once('drain', resolve));
    }
    return res.end();
  } catch (e) {
    // The download broke half way: undo the charge so the browser can ask again for free.
    console.error('Video stream broke', e && e.message);
    if (state.charged && state.key) { await refundCredits(state.key, VIDEO_COST); state.charged = false; }
    if (state.claimed && state.jobId) { try { await redisCmd(['DEL', 'vcharged:' + state.jobId]); } catch (err) { /* ignore */ } }
    try { res.destroy(e); } catch (err) { /* ignore */ }
  }
}

export default async function handler(req, res) {
  const state = { charged: false, key: null, claimed: false, jobId: null };
  try {
    return await handleVideo(req, res, state);
  } catch (err) {
    console.error('generate-video crashed', err && err.stack ? err.stack : (err && err.message));
    if (!res.headersSent) {
      return res.status(500).json({ error: 'Video creation failed on the server. Please try again.', code: 'server_error' });
    }
    try { res.destroy(err); } catch (e) { /* ignore */ }
  }
}
