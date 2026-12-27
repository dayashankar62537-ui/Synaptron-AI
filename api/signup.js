// At most `limit` signups per IP in the window. Uses the same Upstash Redis as the chat.
async function tooMany(req, limit, seconds) {
  const clean = (v) => String(v || '').trim().replace(/^["']+|["']+$/g, '');
  const url = clean(process.env.UPSTASH_REDIS_REST_URL);
  const token = clean(process.env.UPSTASH_REDIS_REST_TOKEN);
  if (!url || !token) return false;
  const ip = String(req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || 'unknown').split(',')[0].trim();
  const cmd = async (c) => {
    const r = await fetch(url, { method: 'POST', headers: { Authorization: 'Bearer ' + token }, body: JSON.stringify(c), signal: AbortSignal.timeout(4000) });
    if (!r.ok) throw new Error('redis ' + r.status);
    return (await r.json()).result;
  };
  try {
    const key = 'rl:signup:' + ip;
    await cmd(['SET', key, '0', 'EX', String(seconds), 'NX']);
    return Number(await cmd(['INCR', key])) > limit;
  } catch (e) {
    return false;
  }
}

export default async function handler(req, res) {
  // Only allow POST request
  if (req.method !== 'POST') {
    return res.status(405).json({ success: false, error: 'Method not allowed' });
  }

  try {
    if (await tooMany(req, 5, 600)) {
      return res.status(429).json({ success: false, error: 'Too many attempts. Please try again in a few minutes.' });
    }

    const body = req.body || {};
    const name = String(body.name || '').trim().slice(0, 80);
    const email = String(body.email || '').trim().toLowerCase();

    if (email.length > 200 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ success: false, error: 'A valid email is required.' });
    }

    // Console log for incoming signups
    console.log("New signup received");

    // Success response
    return res.status(200).json({
      success: true,
      message: "Signup successful! We will notify you when your plan is ready.",
      user: { name, email }
    });
  } catch (error) {
    return res.status(500).json({ success: false, error: "Server error. Please try again." });
  }
}
