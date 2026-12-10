// api/feedback.js  (Vercel serverless function)
// Saves the like / dislike a user gives to an AI answer, with the optional note they typed.
//
//   POST /api/feedback   { rating: 'up' | 'down', reply: '<answer text>', comment?: '<note>' }  ->  { ok: true }
//   GET  /api/feedback   header  x-admin-key: <FEEDBACK_ADMIN_KEY>   ->  { counts, items: [newest first] }
//                         optional ?limit=50 (max 200) and ?rating=up|down
//
// Storage: the same Upstash Redis you already use for credits (UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN).
// Add one Vercel variable, FEEDBACK_ADMIN_KEY (any long random text), to be able to read the feedback.
// Nothing here is ever public: users cannot read other people's feedback.

import nodeCrypto from 'node:crypto';

function cleanEnv(v) { return String(v || '').trim().replace(/^["']+|["']+$/g, '').trim(); }

async function redis(cmd) {
  const url = cleanEnv(process.env.UPSTASH_REDIS_REST_URL);
  const token = cleanEnv(process.env.UPSTASH_REDIS_REST_TOKEN);
  if (!url || !token) throw new Error('Store is not configured');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const r = await fetch(url, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(cmd),
      signal: ctrl.signal
    });
    const d = await r.json().catch(() => null);
    if (!r.ok || !d || d.error) throw new Error('Store error');
    return d.result;
  } finally { clearTimeout(timer); }
}

// best-effort protection against bursts (per server instance)
const buckets = new Map();
function limited(ip, limit, windowMs) {
  const now = Date.now();
  const e = buckets.get(ip);
  if (!e || now - e.start > windowMs) { buckets.set(ip, { start: now, count: 1 }); return false; }
  e.count += 1;
  if (buckets.size > 5000) for (const [k, v] of buckets) if (now - v.start > 3600000) buckets.delete(k);
  return e.count > limit;
}
function clientIp(req) {
  const fwd = req.headers && (req.headers['x-forwarded-for'] || req.headers['x-real-ip']);
  return fwd ? String(fwd).split(',')[0].trim() : (req.socket && req.socket.remoteAddress) || 'unknown';
}
function safeEqual(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && nodeCrypto.timingSafeEqual(x, y);
}

const LIST_KEY = 'feedback:list';
const MAX_KEPT = 5000;

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  try {
    if (req.method === 'POST') {
      if (limited(clientIp(req), 30, 10 * 60 * 1000)) return res.status(429).json({ error: 'Too many requests. Please wait a moment.' });
      const b = req.body && typeof req.body === 'object' ? req.body : {};
      const rating = b.rating === 'up' || b.rating === 'down' ? b.rating : null;
      if (!rating) return res.status(400).json({ error: 'Invalid rating.' });
      const reply = typeof b.reply === 'string' ? b.reply.slice(0, 1500) : '';
      const comment = typeof b.comment === 'string' ? b.comment.trim().slice(0, 1000) : '';
      const item = { id: nodeCrypto.randomBytes(6).toString('hex'), ts: Date.now(), rating, reply, comment };
      await redis(['LPUSH', LIST_KEY, JSON.stringify(item)]);
      await redis(['LTRIM', LIST_KEY, '0', String(MAX_KEPT - 1)]);
      await redis(['INCR', 'feedback:count:' + rating]);
      return res.status(200).json({ ok: true });
    }

    if (req.method === 'GET') {
      const key = cleanEnv(process.env.FEEDBACK_ADMIN_KEY);
      const sent = String((req.headers && req.headers['x-admin-key']) || '');
      if (!key || !safeEqual(sent, key)) return res.status(401).json({ error: 'Not allowed.' });
      const limit = Math.min(200, Math.max(1, Number(req.query && req.query.limit) || 50));
      const only = req.query && (req.query.rating === 'up' || req.query.rating === 'down') ? req.query.rating : null;
      const rows = (await redis(['LRANGE', LIST_KEY, '0', String(only ? MAX_KEPT - 1 : limit - 1)])) || [];
      let items = rows.map((r) => { try { return JSON.parse(r); } catch (e) { return null; } }).filter(Boolean);
      if (only) items = items.filter((i) => i.rating === only).slice(0, limit);
      const up = Number(await redis(['GET', 'feedback:count:up'])) || 0;
      const down = Number(await redis(['GET', 'feedback:count:down'])) || 0;
      return res.status(200).json({ counts: { up, down }, items });
    }

    res.setHeader('Allow', 'GET, POST');
    return res.status(405).json({ error: 'Method not allowed.' });
  } catch (e) {
    console.error('Feedback error', e && e.message);
    return res.status(503).json({ error: 'Could not save your feedback right now.' });
  }
}
