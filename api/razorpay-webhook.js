// api/razorpay-webhook.js - activates the plan when a Razorpay payment link is paid.
// Vercel variables: RAZORPAY_WEBHOOK_SECRET, UPSTASH_REDIS_REST_URL, UPSTASH_REDIS_REST_TOKEN
import crypto from 'node:crypto';

// Payment link amount in US cents -> plan. Change these if you change prices.
const PLANS = {
  999: { tier: 'basic', days: 31, rank: 1 },
  9999: { tier: 'pro', days: 366, rank: 2 },
  49900: { tier: 'lifetime', days: 0, rank: 3 },   // $499 (new price)
  99999: { tier: 'lifetime', days: 0, rank: 3 }    // old $999.99 link, still honoured
};

const clean = (v) => String(v || '').trim().replace(/^["']+|["']+$/g, '').trim();
const reply = (status, data) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });

async function redis(cmd) {
  const r = await fetch(clean(process.env.UPSTASH_REDIS_REST_URL), {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + clean(process.env.UPSTASH_REDIS_REST_TOKEN), 'Content-Type': 'application/json' },
    body: JSON.stringify(cmd)
  });
  const d = await r.json();
  if (!r.ok || d.error) throw new Error('Redis error');
  return d.result;
}

export async function POST(request) {
  const secret = clean(process.env.RAZORPAY_WEBHOOK_SECRET);
  if (!secret) return reply(500, { error: 'Webhook secret not set' });

  const raw = await request.text();
  const expected = Buffer.from(crypto.createHmac('sha256', secret).update(raw).digest('hex'));
  const given = Buffer.from(request.headers.get('x-razorpay-signature') || '');
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return reply(400, { error: 'Bad signature' });

  const body = JSON.parse(raw);
  if (body.event !== 'payment_link.paid') return reply(200, { ignored: true });

  const link = body.payload?.payment_link?.entity || {};
  const payment = body.payload?.payment?.entity || {};
  const plan = link.currency === 'USD' ? PLANS[link.amount] : null;
  const email = String(payment.email || link.customer?.email || '').trim().toLowerCase();
  if (!plan || !email || email === 'void@razorpay.com') {
    console.error('Payment not matched, activate by hand:', payment.id, link.amount, link.currency);
    return reply(200, { matched: false });
  }

  // Razorpay can send the same event twice: handle each payment only once.
  const seen = 'rzp:' + payment.id;
  if (!(await redis(['SET', seen, '1', 'NX']))) return reply(200, { duplicate: true });

  try {
    const now = Date.now();
    let old = null;
    const v = await redis(['GET', 'plan:' + email]);
    try { old = JSON.parse(v); } catch (e) { old = null; }
    const active = old && (!old.until || old.until > now);
    const oldRank = v === 'paid' ? 4 : active ? Object.values(PLANS).find((p) => p.tier === old.tier)?.rank || 0 : 0;
    if (oldRank > plan.rank) {
      console.error('Lower plan bought while a higher one is active, check:', payment.id);
      return reply(200, { kept: true });
    }
    const renew = active && old.tier === plan.tier;
    const from = renew && old.until ? old.until : now;
    const next = { tier: plan.tier, start: renew ? old.start : now, until: plan.days ? from + plan.days * 86400000 : 0 };
    await redis(['SET', 'plan:' + email, JSON.stringify(next)]);
    return reply(200, { activated: plan.tier });
  } catch (e) {
    await redis(['DEL', seen]).catch(() => {});
    return reply(500, { error: 'Try again' });   // Razorpay retries
  }
}
