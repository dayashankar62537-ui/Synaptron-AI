// api/feedback.js  (Vercel serverless function)
// Saves the like / dislike a user gives to an AI answer, plus the optional note they typed,
// into your Supabase table `chat_feedback` (the same Supabase project your support page uses),
// so you read it in the Supabase dashboard: Table Editor -> chat_feedback.
//
//   POST /api/feedback   { rating: 'up' | 'down', reply: '<answer text>', comment?: '<note>' }  ->  { ok: true }
//
// Run feedback_table.sql once in Supabase (SQL Editor) to create the table.
// Optional Vercel variables (the defaults below are the project and publishable key already in your support page):
//   SUPABASE_URL, SUPABASE_KEY   (use a service-role key here if you ever lock the table down further)
// The table only lets the public ADD rows, never read them, so nobody can see other users' feedback.

const SB_URL = (process.env.SUPABASE_URL || 'https://iiktxvssnwaonzbdikta.supabase.co').trim().replace(/\/+$/, '');
const SB_KEY = (process.env.SUPABASE_KEY || 'sb_publishable_VJdIQ1D3_AxmoboLq8eH7A_tOcHEgE3').trim();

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

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed.' });
  }
  try {
    if (limited(clientIp(req), 30, 10 * 60 * 1000)) return res.status(429).json({ error: 'Too many requests. Please wait a moment.' });
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    const rating = b.rating === 'up' || b.rating === 'down' ? b.rating : null;
    if (!rating) return res.status(400).json({ error: 'Invalid rating.' });
    const row = {
      rating,
      reply: typeof b.reply === 'string' ? b.reply.slice(0, 1500) : '',
      comment: typeof b.comment === 'string' ? b.comment.trim().slice(0, 1000) : ''
    };
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    let r;
    try {
      r = await fetch(SB_URL + '/rest/v1/chat_feedback', {
        method: 'POST',
        headers: { apikey: SB_KEY, Authorization: 'Bearer ' + SB_KEY, 'Content-Type': 'application/json', Prefer: 'return=minimal' },
        body: JSON.stringify(row),
        signal: ctrl.signal
      });
    } finally { clearTimeout(timer); }
    if (!r.ok) {
      console.error('Supabase feedback insert failed', r.status, (await r.text().catch(() => '')).slice(0, 300));
      return res.status(503).json({ error: 'Could not save your feedback right now.' });
    }
    return res.status(200).json({ ok: true });
  } catch (e) {
    console.error('Feedback error', e && e.message);
    return res.status(503).json({ error: 'Could not save your feedback right now.' });
  }
}
