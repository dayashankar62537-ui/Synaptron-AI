// Aviqo AI - image generation through Pollinations (gen.pollinations.ai).
// Save as api/generate-image.js. The browser sends { prompt, aspect, user: { email } }
// and gets back { image: "data:image/jpeg;base64,..." }. Keys stay on the server.
//
// Vercel Environment Variables (Production):
//   POLLINATIONS_API_KEY - secret key (starts with sk_)
//   POLLINATIONS_MODEL   - optional, default black-forest-labs/flux.1-schnell
//   UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN - same store as chat (credits and plans)
//
// Plan rules:
//   - Free users: credits from the shared store (10 at start), 2 credits per image,
//     and at most DAILY_IMAGE_LIMIT images per day. Over the limit -> 402 with upgrade: true.
//   - Paid users: a key plan:<email> with value "paid" skips the credit and daily limits.
//   - If the credits store is down, images are allowed (fail open) and nothing is charged.
//   - Credits are refunded whenever the image is not produced (provider error, timeout, crash).
//
// File size: the model returns a lossless PNG, which is far larger than what ChatGPT-style
// tools send back. After a successful generation this re-encodes it as a JPEG (same pixel
// size, no visible quality loss at this quality setting) so the file the browser receives is
// much smaller. This step needs the "sharp" package: run `npm install sharp` in the project
// (it is already preinstalled on Vercel's build image, so no extra config is usually needed).
// If "sharp" is not installed, the original, larger PNG is still sent so nothing breaks.
//
// Smaller files: the result is also scaled down so its longest side is at most IMAGE_MAX_SIDE
// (default 896 px) and saved as JPEG at IMAGE_JPEG_QUALITY (default 78). A 1024 px image goes from
// ~1.5 MB (PNG) to roughly 80-150 KB. Both numbers can be changed with Vercel environment variables.
//
// Correct spelling: image models draw letters, they do not "write" them, so text inside images
// often comes out misspelled. buildPrompt() finds the exact words the user wants in the picture
// (anything in quotes), tells the model to copy them letter by letter, keeps them short, and asks
// for no extra or invented text. For the best text accuracy also set POLLINATIONS_MODEL to a model
// that is strong at text (for example gptimage; it costs more Pollen than flux.1-schnell).

// Vercel default timeout is too short for an image model. Keep this above BUDGET_MS.
export const config = { maxDuration: 60 };

const MODEL = (process.env.POLLINATIONS_MODEL || '').trim() || 'black-forest-labs/flux.1-schnell';
const MAX_PROMPT = 500;
const TIMEOUT_MS = 30000;   // one provider attempt
const BUDGET_MS = 50000;    // whole request, leaves room under maxDuration
const IMAGE_COST = 2;
const DAILY_IMAGE_LIMIT = 5;
const FREE_CREDITS = 10;
const envNum = (name, def, min, max) => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= min && n <= max ? Math.round(n) : def;
};
const JPEG_QUALITY = envNum('IMAGE_JPEG_QUALITY', 78, 40, 95);   // lower = smaller file
const MAX_SIDE = envNum('IMAGE_MAX_SIDE', 896, 384, 2048);        // longest side of the image sent to the browser, in px

// Model capabilities. The provider documents only prompt and steps for FLUX.1 schnell, so the
// width/height we send are requested per image and CHECKED against the image sharp decodes back.
// A resolution level is enabled only when its scale is a number here (null = not supported).
const MODEL_CAPS = {
  label: MODEL,
  aspects: {
    '1:1': [1024, 1024],
    '16:9': [1344, 768],
    '9:16': [768, 1344],
    '4:3': [1024, 768],
    '3:4': [768, 1024],
    '4:5': [896, 1120]   // kept for the Design Studio page
  },
  resolutions: { standard: 1, high: null, max: null }
};
const ASPECT_LABELS = { auto: 'Auto', '1:1': 'Square (1:1)', '16:9': 'Landscape (16:9)', '9:16': 'Portrait (9:16)', '4:3': 'Standard (4:3)', '3:4': 'Portrait Photo (3:4)', '4:5': 'Portrait (4:5)' };
const RESOLUTION_LABELS = { standard: 'Standard', high: 'High Resolution', max: 'Maximum Available' };
const ASPECTS = MODEL_CAPS.aspects;

const ALLOWED_ORIGINS = [
  'https://synaptron-ai.vercel.app'
];

function setCors(req, res) {
  const origin = req.headers.origin;
  if (origin && ALLOWED_ORIGINS.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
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

function creditKeyFor(user, ip) {
  const email = user && typeof user.email === 'string' ? user.email.trim().toLowerCase() : '';
  if (email.length <= 200 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { id: email, key: 'credits:' + email };
  return { id: null, key: 'credits:ip:' + ip };
}

async function isPaid(id) {
  if (!id) return false;
  const v = await redisCmd(['GET', 'plan:' + id]);
  return v === 'paid';
}

async function getCredits(key) {
  await redisCmd(['SETNX', key, String(FREE_CREDITS)]);
  return Number(await redisCmd(['GET', key])) || 0;
}

// Returns the new balance, or null if there are not enough credits.
async function spendCredits(key, cost) {
  await getCredits(key);
  const left = Number(await redisCmd(['DECRBY', key, String(cost)]));
  if (left < 0) {
    await redisCmd(['INCRBY', key, String(cost)]);
    return null;
  }
  return left;
}

async function refundCredits(key, cost) {
  try { await redisCmd(['INCRBY', key, String(cost)]); } catch (e) { console.error('Refund failed'); }
}

function dayKeyFor(id) {
  const day = new Date().toISOString().slice(0, 10);
  return 'imgday:' + id + ':' + day;
}

async function imagesToday(id) {
  return Number(await redisCmd(['GET', dayKeyFor(id)])) || 0;
}

async function countImage(id) {
  const k = dayKeyFor(id);
  const n = Number(await redisCmd(['INCR', k]));
  if (n === 1) await redisCmd(['EXPIRE', k, '90000']);
}

// ---- Spelling: build a prompt that makes the model copy the requested words exactly ----
// Exact words are the ones the user put in quotes: "SUMMER SALE", 'Aviqo', “Happy Diwali”.
function extractQuotedTexts(prompt) {
  const out = [];
  const re = /"([^"\n]{1,80})"|\u201c([^\u201d\n]{1,80})\u201d|\u2018([^\u2019\n]{1,80})\u2019|(?:^|[\s(\[:,-])'([^'\n]{1,80})'(?=$|[\s).,!?:;\]-])/g;
  let m;
  while ((m = re.exec(prompt)) && out.length < 4) {
    const t = (m[1] || m[2] || m[3] || m[4] || '').replace(/\s+/g, ' ').trim();
    if (t && !out.includes(t)) out.push(t);
  }
  return out;
}

const TEXT_HEAVY = /\b(poster|banner|logo|sign|signboard|billboard|board|card|flyer|cover|thumbnail|label|badge|sticker|menu|brochure|invitation|title|heading|headline|slogan|tagline|caption|text|written|writing|quote|lettering|typography|name|likha|likhe|likhna)\b/i;

function buildPrompt(prompt) {
  const texts = extractQuotedTexts(prompt);
  const hasNonLatin = texts.some((t) => /[^\u0000-\u024f\u2000-\u206f]/.test(t));
  let extra;
  if (texts.length) {
    const spelled = texts.map((t) => '"' + t + '"').join(' and ');
    // Spelling the letters out gives the model a second, character-level cue.
    const letters = texts.length === 1 && texts[0].length <= 24 && !hasNonLatin
      ? ' Spelling: ' + texts[0].toUpperCase().split('').map((c) => (c === ' ' ? '(space)' : c)).join('-') + '.'
      : '';
    extra = ' The image must contain exactly this text and nothing else: ' + spelled + '.' + letters +
      ' Copy every letter exactly as written, same spelling, no missing, doubled, swapped or extra letters.' +
      ' Clean, large, bold, high-contrast, perfectly horizontal lettering, sharp edges, easy to read.' +
      ' No other words, no random letters, no watermark, no signature.';
  } else if (TEXT_HEAVY.test(prompt)) {
    // No exact words were given: stop the model from inventing garbled pseudo-words.
    extra = ' Keep any text to a minimum, only short, correctly spelled English words, clean bold lettering.' +
      ' No gibberish, no random or fake letters, no watermark.';
  } else {
    extra = ' No text, no letters, no watermark.';
  }
  // Keep the URL a sane length for the provider.
  return (prompt + extra).slice(0, 1100);
}

// Reads width and height from the PNG header of a data URL. Null if it is not a PNG.
function pngSize(dataUrl) {
  const m = /^data:image\/png;base64,(.+)$/.exec(String(dataUrl || ''));
  if (!m) return null;
  const buf = Buffer.from(m[1].slice(0, 64), 'base64');
  if (buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47 || buf.toString('ascii', 12, 16) !== 'IHDR') return null;
  return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
}

// Scales the image down (longest side MAX_SIDE) and re-encodes it as a small JPEG, so the file this
// sends to the browser is far smaller than the provider's PNG.
// Returns { image, w, h } on success, or null if "sharp" is unavailable or decoding fails -
// the caller then falls back to sending the original PNG so nothing breaks.
async function compressImage(dataUrl) {
  const m = /^data:image\/(?:png|jpeg|webp);base64,(.+)$/.exec(String(dataUrl || ''));
  if (!m) return null;
  let sharp;
  try {
    sharp = (await import('sharp')).default;
  } catch (e) {
    console.error('Image compression skipped: the "sharp" package is not installed. Run `npm install sharp`.');
    return null;
  }
  try {
    const input = Buffer.from(m[1], 'base64');
    const meta = await sharp(input).metadata();
    // Scale down only (never up) so the longest side is at most MAX_SIDE, then save as a small JPEG.
    const { data, info } = await sharp(input)
      .rotate()
      .resize({ width: MAX_SIDE, height: MAX_SIDE, fit: 'inside', withoutEnlargement: true, kernel: 'lanczos3' })
      .flatten({ background: '#ffffff' })
      .jpeg({ quality: JPEG_QUALITY, mozjpeg: true, chromaSubsampling: '4:2:0' })
      .toBuffer({ resolveWithObject: true });
    return {
      image: 'data:image/jpeg;base64,' + data.toString('base64'),
      w: info.width || null, h: info.height || null,          // size of the file sent to the browser
      srcW: meta.width || null, srcH: meta.height || null,    // size the provider returned
      bytes: data.length
    };
  } catch (e) {
    console.error('Image compression failed, sending the original file', e && e.message);
    return null;
  }
}

// What the UI may offer for this model. Sent by GET /api/generate-image.
function capabilities() {
  return {
    model: MODEL_CAPS.label,
    defaults: { aspect: 'auto', resolution: 'standard' },
    aspects: [{ id: 'auto', label: ASPECT_LABELS.auto, enabled: true }].concat(
      ['1:1', '16:9', '9:16', '4:3', '3:4'].map((id) => ({ id, label: ASPECT_LABELS[id], enabled: true }))
    ),
    resolutions: Object.keys(RESOLUTION_LABELS).map((id) => {
      const on = MODEL_CAPS.resolutions[id] !== null && MODEL_CAPS.resolutions[id] !== undefined;
      return on
        ? { id, label: RESOLUTION_LABELS[id], enabled: true }
        : { id, label: RESOLUTION_LABELS[id], enabled: false, reason: 'Not supported by ' + MODEL_CAPS.label + ' here. Only the standard size is verified.' };
    }),
    note: 'Each result reports the size the provider actually returned.'
  };
}

// ---- Pollinations call. Retries once on 429/5xx/network errors, never past the request budget. ----
async function callPollinations(key, prompt, size, deadline) {
  // A random seed gives a new image each time (the default seed is fixed).
  const seed = Math.floor(Math.random() * 2147483647);
  const params = new URLSearchParams({ model: MODEL, seed: String(seed) });
  if (size) { params.set('width', String(size[0])); params.set('height', String(size[1])); }
  const url = 'https://gen.pollinations.ai/image/' + encodeURIComponent(prompt) + '?' + params;
  const scrub = (text) => String(text || '').split(key).join('[hidden]');
  let lastError = null;

  for (let attempt = 1; attempt <= 2; attempt++) {
    const left = deadline - Date.now();
    if (left < 4000) {
      lastError = lastError || { status: 504, message: 'Image generation timed out. Please try again.' };
      break;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.min(TIMEOUT_MS, left));
    try {
      const r = await fetch(url, { headers: { 'Authorization': 'Bearer ' + key }, signal: controller.signal });
      const type = (r.headers.get('content-type') || '').split(';')[0];
      if (r.ok && type.startsWith('image/')) {
        const buf = Buffer.from(await r.arrayBuffer());
        if (buf.length) return { ok: true, image: `data:${type};base64,${buf.toString('base64')}` };
        lastError = { status: 502, message: 'The image model returned an empty file.' };
      } else {
        const text = (await r.text().catch(() => '')).slice(0, 300);
        lastError = { status: r.ok ? 502 : r.status, message: scrub('Pollinations HTTP ' + r.status + ': ' + text) };
      }
    } catch (err) {
      lastError = err && err.name === 'AbortError'
        ? { status: 504, message: 'Image generation timed out. Please try again.' }
        : { status: 503, message: 'Could not reach the image service. Please try again.' };
    } finally {
      clearTimeout(timer);
    }
    const retryable = lastError.status === 429 || lastError.status >= 500;
    if (!retryable || attempt === 2) break;
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
  return { ok: false, status: lastError.status, message: lastError.message };
}

// ---- Request handling. `state` records a charge so it can be refunded on any failure. ----
async function handleImage(req, res, state) {
  setCors(req, res);
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method === 'GET') return res.status(200).json(capabilities());
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const key = (process.env.POLLINATIONS_API_KEY || '').trim();
  if (!key.startsWith('sk_')) {
    console.error('Image not configured: POLLINATIONS_API_KEY missing or not an sk_ key');
    return res.status(500).json({
      error: 'Image generation is not configured. Add POLLINATIONS_API_KEY (sk_...) in Vercel and redeploy.',
      code: 'not_configured'
    });
  }

  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch (e) { body = null; }
  }
  const prompt = body && typeof body.prompt === 'string' ? body.prompt.trim() : '';
  if (!prompt) return res.status(400).json({ error: 'Please describe the image you want.' });
  if (prompt.length > MAX_PROMPT) {
    return res.status(400).json({ error: 'Image description is too long. Keep it under 500 characters.' });
  }

  // Validate the settings BEFORE any credits are spent.
  const aspect = body && body.aspect ? String(body.aspect) : 'auto';
  if (aspect !== 'auto' && !Object.prototype.hasOwnProperty.call(ASPECTS, aspect)) {
    return res.status(400).json({ error: 'Choose Auto, 1:1, 16:9, 9:16, 4:3 or 3:4.' });
  }
  const resolution = body && body.resolution ? String(body.resolution) : 'standard';
  if (!Object.prototype.hasOwnProperty.call(RESOLUTION_LABELS, resolution)) {
    return res.status(400).json({ error: 'Choose Standard, High Resolution or Maximum Available.' });
  }
  const scale = MODEL_CAPS.resolutions[resolution];
  if (scale === null || scale === undefined) {
    return res.status(400).json({ error: RESOLUTION_LABELS[resolution] + ' is not supported by ' + MODEL_CAPS.label + '. Choose Standard.' });
  }
  // Auto sends no size, so the model's own default is used. Otherwise the size is requested.
  const size = aspect === 'auto' ? null : ASPECTS[aspect].map((v) => Math.round((v * scale) / 8) * 8);

  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
  const who = creditKeyFor(body && body.user, ip);

  // ---- Plan, daily limit and credits (fail open if the store is down) ----
  let paid = false;
  let counted = false;
  try {
    paid = await isPaid(who.id);
    if (!paid && who.id) {
      if ((await imagesToday(who.id)) >= DAILY_IMAGE_LIMIT) {
        return res.status(402).json({
          error: `You have used your ${DAILY_IMAGE_LIMIT} free images for today. Upgrade to a paid plan to keep creating images.`,
          upgrade: true
        });
      }
    }
    if (!paid) {
      const left = await spendCredits(who.key, IMAGE_COST);
      if (left === null) {
        return res.status(402).json({
          error: 'You do not have enough credits for an image (it costs 2). Upgrade to a paid plan to keep creating.',
          credits: 0,
          upgrade: true
        });
      }
      state.charged = true;
      state.key = who.key;
    }
  } catch (e) {
    console.error('Credits store unavailable, allowing image', e && e.message);
  }

  // ---- Generate ----
  const deadline = Date.now() + BUDGET_MS;
  const finalPrompt = buildPrompt(prompt);
  let result = await callPollinations(key, finalPrompt, size, deadline);
  let fellBack = false;
  // If the model rejects or fails with a requested size, retry once with its default size. The response says so.
  if (!result.ok && size && result.status === 400) {
    result = await callPollinations(key, finalPrompt, null, deadline);
    fellBack = true;
  }

  if (!result.ok) {
    if (state.charged) { await refundCredits(state.key, IMAGE_COST); state.charged = false; }
    // The provider error is logged in full (key already removed) so it can be read in Vercel logs.
    console.error('Image provider failed', JSON.stringify({ providerStatus: result.status, message: result.message, model: MODEL, sizeRequested: !!size, fellBack, promptChars: prompt.length }));
    const status = result.status === 429 ? 429 : (result.status === 504 ? 504 : 502);
    const code = result.status === 429 ? 'rate_limited' : (result.status === 504 ? 'timeout' : 'provider_error');
    return res.status(status).json({ error: result.message, code, providerStatus: result.status, credited: false });
  }

  // Count the image for the daily limit only after it succeeded.
  if (!paid && who.id) {
    try { await countImage(who.id); counted = true; } catch (e) { console.error('Daily count failed'); }
  }

  // The size is confirmed from the PNG we got back from the provider.
  const providerSize = pngSize(result.image);

  // Shrink the file for the browser (same pixel size, much smaller bytes). Falls back to the
  // original PNG if "sharp" is not installed or compression fails for any reason.
  const compressed = await compressImage(result.image);
  const finalImage = compressed ? compressed.image : result.image;
  const actual = compressed ? { w: compressed.w, h: compressed.h } : providerSize;
  const fromProvider = compressed && compressed.srcW ? { w: compressed.srcW, h: compressed.srcH } : providerSize;

  const sizeApplied = !!size && !fellBack && !!fromProvider && fromProvider.w === size[0] && fromProvider.h === size[1];
  return res.status(200).json({
    image: finalImage,
    model: MODEL,
    counted,
    aspect,
    resolution,
    requested: { aspect, resolution, width: size ? size[0] : null, height: size ? size[1] : null },
    width: actual ? actual.w : null,
    height: actual ? actual.h : null,
    sizeApplied,
    compressed: !!compressed,
    bytes: compressed ? compressed.bytes : null,
    providerWidth: fromProvider ? fromProvider.w : null,
    providerHeight: fromProvider ? fromProvider.h : null
  });
}

export default async function handler(req, res) {
  const state = { charged: false, key: null };
  try {
    return await handleImage(req, res, state);
  } catch (err) {
    console.error('generate-image crashed', err && err.stack ? err.stack : (err && err.message));
    if (state.charged && state.key) await refundCredits(state.key, IMAGE_COST);
    if (!res.headersSent) {
      return res.status(500).json({ error: 'Image generation failed on the server. Your credits were not charged. Please try again.', code: 'server_error', credited: false });
    }
  }
}
