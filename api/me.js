// api/me.js
// Looks up a signup's current status by email — used by the frontend to
// refresh the profile pill (name, plan, verified) on page load.
// GET  /api/me              -> the signed-in user and plan
// POST /api/me {credential}  -> Google sign-in (sets the login cookie); {logout:true} clears it

import crypto from 'node:crypto';

const GOOGLE_CLIENT_ID = '172581719057-v6rh73j8ejakc2u0s5s2f3d84jh058uf.apps.googleusercontent.com';
const env = (v) => String(v || '').trim().replace(/^["']+|["']+$/g, '').trim();
const hmac = (p) => crypto.createHmac('sha256', env(process.env.SESSION_SECRET)).update(p).digest('base64url');
const cookie = (value, age) => 'aviqo_login=' + value + '; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=' + age;

function session(req) {
  const m = /(?:^|;\s*)aviqo_login=([\w-]+)\.([\w-]+)/.exec(req.headers.cookie || '');
  if (!env(process.env.SESSION_SECRET) || !m) return null;
  const ok = hmac(m[1]);
  if (m[2].length !== ok.length || !crypto.timingSafeEqual(Buffer.from(m[2]), Buffer.from(ok))) return null;
  try { const o = JSON.parse(Buffer.from(m[1], 'base64url').toString()); return o.exp > Date.now() ? o : null; } catch (e) { return null; }
}

async function signIn(req, res) {
  const body = req.body || {};
  if (body.logout) {
    res.setHeader('Set-Cookie', cookie('', 0));
    return res.status(200).json({ ok: true });
  }
  if (!env(process.env.SESSION_SECRET)) return res.status(500).json({ error: 'Server is not configured.' });
  // Google checks the token's signature and expiry; we check it was issued for this site.
  const r = await fetch('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(String(body.credential || '')));
  const g = await r.json().catch(() => ({}));
  if (!r.ok || g.aud !== GOOGLE_CLIENT_ID || String(g.email_verified) !== 'true') {
    return res.status(401).json({ error: 'Google sign-in could not be verified.' });
  }
  const p = Buffer.from(JSON.stringify({ e: g.email.toLowerCase(), n: g.name || '', exp: Date.now() + 30 * 864e5 })).toString('base64url');
  res.setHeader('Set-Cookie', cookie(p + '.' + hmac(p), 30 * 86400));
  return res.status(200).json({ ok: true });
}

// The paid plan lives in Redis (written by api/razorpay-webhook.js). Returns 'free' if there is none or it expired.
async function paidTier(email) {
  const clean = (v) => String(v || '').trim().replace(/^["']+|["']+$/g, '').trim();
  try {
    const r = await fetch(clean(process.env.UPSTASH_REDIS_REST_URL), {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + clean(process.env.UPSTASH_REDIS_REST_TOKEN), 'Content-Type': 'application/json' },
      body: JSON.stringify(['GET', 'plan:' + email]),
      signal: AbortSignal.timeout(5000)
    });
    const v = (await r.json()).result;
    if (!v) return 'free';
    if (v === 'paid') return 'pro';
    const p = JSON.parse(v);
    return p.until && Date.now() >= p.until ? 'free' : p.tier;
  } catch (e) {
    return 'free';
  }
}

async function route(req, res) {
  if (req.method === 'POST') return signIn(req, res);
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  // Only the signed-in person's own details: an email in the URL is ignored.
  const me = session(req);
  if (!me) return res.status(401).json({ error: 'Not signed in.' });
  const email = me.e;
  const user = { name: me.n || email.split('@')[0], email, plan: await paidTier(email), verified: true };

  const connectionString = process.env.POSTGRES_URL || process.env.DATABASE_URL;
  if (!connectionString) return res.status(200).json({ user });

  // The database only adds the display name. If it fails, the user and plan are still returned.
  let client;
  try {
    const { default: pg } = await import('pg');
    client = new pg.Client({ connectionString, ssl: { rejectUnauthorized: false }, connectionTimeoutMillis: 4000 });
    await client.connect();
    const result = await client.query(
      `SELECT name, email, plan, verified FROM signups WHERE email = $1`,
      [email]
    );
    await client.end();

    const row = result.rows[0];
    return res.status(200).json({ user: { ...user, name: (row && row.name) || user.name } });
  } catch (err) {
    console.error('me: database', err && err.message);
    try { if (client) await client.end(); } catch (e) {}
    return res.status(200).json({ user });
  }
}

export default async function handler(req, res) {
  try {
    return await route(req, res);
  } catch (err) {
    console.error('me:', err);
    return res.status(500).json({ error: 'Server error', detail: String((err && err.message) || err).slice(0, 200) });
  }
}
