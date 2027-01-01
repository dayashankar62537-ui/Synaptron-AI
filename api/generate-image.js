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
import { randomBytes, createHash, createHmac, timingSafeEqual } from 'node:crypto';

export const config = { maxDuration: 60 };

const MODEL = (process.env.POLLINATIONS_MODEL || '').trim() || 'black-forest-labs/flux.1-schnell';
const MAX_PROMPT = 500;
const TIMEOUT_MS = 30000;   // one provider attempt
const BUDGET_MS = 55000;    // whole request, leaves room under maxDuration
const DESIGN_TIMEOUT_MS = 50000;   // text-capable models are slower
// Models that can spell. Used for posters, wishes and banners; MODEL is the fallback.
const TEXT_MODELS = (process.env.POLLINATIONS_TEXT_MODEL || 'gptimage-large,gptimage').split(',').map((m) => m.trim()).filter(Boolean);
const IMAGE_COST = 2;
const DAILY_IMAGE_LIMIT = 5;
// Same free balance and reset window as api/chat.js (both share one balance per user).
const FREE_CREDITS = Math.max(1, Number(String(process.env.FREE_CREDITS || '').replace(/["'\s]/g, '')) || 10);
const FREE_WINDOW_MS = Math.max(0.05, Number(String(process.env.FREE_CREDIT_WINDOW_HOURS || '').replace(/["'\s]/g, '')) || 5) * 3600000;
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
// Same cleanup as api/chat.js: Vercel values often carry spaces, newlines or quotes.
const cleanEnv = (v) => String(v || '').trim().replace(/^["']+|["']+$/g, '').trim();
async function redisCmd(cmd) {
  const url = cleanEnv(process.env.UPSTASH_REDIS_REST_URL);
  const token = cleanEnv(process.env.UPSTASH_REDIS_REST_TOKEN);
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

const resetKeyFor = (key) => 'creditsreset:' + key.replace(/^credits:/, '');

async function getCredits(key) {
  await redisCmd(['SETNX', key, String(FREE_CREDITS)]);
  const resetAt = Number(await redisCmd(['GET', resetKeyFor(key)])) || 0;
  if (resetAt && Date.now() >= resetAt) {
    await redisCmd(['SET', key, String(FREE_CREDITS)]);
    await redisCmd(['DEL', resetKeyFor(key)]);
  }
  return Number(await redisCmd(['GET', key])) || 0;
}

// Returns the new balance, or null if there are not enough credits.
async function spendCredits(key, cost) {
  await getCredits(key);
  // The reset window starts with the first thing the user spends on, image or chat.
  await redisCmd(['SET', resetKeyFor(key), String(Date.now() + FREE_WINDOW_MS), 'NX']);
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

// ---- Designed posts (wishes, posters, banners), in the style of a finished social media graphic ----
const DESIGN_WORDS = /\b(wish|wishes|greeting|happy|new year|diwali|holi|eid|christmas|birthday|anniversary|festival|post|poster|banner|flyer|thumbnail|invitation|card)\b/i;

function isDesign(prompt) {
  return DESIGN_WORDS.test(prompt) || extractQuotedTexts(prompt).length > 0;
}

// "Happy new year 2027 wishes post images banao" -> "Happy New Year 2027"
function headlineFor(prompt) {
  const m = /\bhappy\s+(new\s+year|diwali|holi|birthday|anniversary|independence\s+day|republic\s+day|lohri|dussehra|janmashtami|raksha\s+bandhan)(\s+20\d\d)?/i.exec(prompt);
  if (!m) return null;
  const year = m[2] || (/new\s+year/i.test(m[1]) ? (/\b20\d\d\b/.exec(prompt) || [''])[0] : '');
  return ('Happy ' + m[1] + ' ' + year).replace(/\s+/g, ' ').trim().replace(/\b[a-z]/g, (c) => c.toUpperCase());
}

function designPrompt(prompt) {
  const quoted = extractQuotedTexts(prompt);
  const headline = quoted.length ? null : headlineFor(prompt);
  // Command words must never end up printed on the picture.
  const idea = prompt.replace(/\b(banao|bnao|bana\s+do|bana\s+dai|bna\s+do|banado|generate|create|make)\b/gi, ' ').replace(/\s+/g, ' ').trim();
  let text;
  if (quoted.length) {
    text = ' Print exactly these words, spelled letter for letter: ' + quoted.map((t) => '"' + t + '"').join(' and ') + '. No other words.';
  } else if (headline) {
    text = ' Large headline, spelled exactly: "' + headline + '". Below it one smaller line, spelled exactly: "Wishing you joy, health and success!". No other words.';
  } else {
    text = ' Use one short, correctly spelled headline that matches the topic, and at most one short line below it. No gibberish.';
  }
  return ('Premium, ready to share social media graphic about: ' + idea + '.' + text +
    ' Professional poster design: rich cinematic background that fits the occasion, deep colors with glowing gold accents, depth and soft light,' +
    ' elegant script and bold 3D typography, clear hierarchy, headline as the hero, balanced composition with safe margins so no text is cut off or overlapping.' +
    ' Sharp, high detail. No watermark, no logo unless asked.').slice(0, 1400);
}

// ---- Exact text: the model paints only the background, the browser writes the words on top ----
// Festivals that get a ready, correctly spelled headline even without the word "happy".
const FESTIVALS = [
  [/new\s*year|naya\s+saal/i, 'Happy New Year', 'May the new year bring you joy, good health and success!'],
  [/independence\s+day|15\s*(?:th\s+)?august|swatantrata\s+diwas/i, 'Happy Independence Day', 'Saluting the spirit of our nation. Jai Hind!'],
  [/republic\s+day|26\s*(?:th\s+)?january|gantantra\s+diwas/i, 'Happy Republic Day', 'Proud of our Constitution. Jai Hind!'],
  [/diwali|deepavali/i, 'Happy Diwali', 'May your home be filled with light and happiness!'],
  [/\bholi\b/i, 'Happy Holi', 'May your life be full of colours and joy!'],
  [/\beid\b/i, 'Eid Mubarak', 'Peace and happiness to you and your family!'],
  [/christmas/i, 'Merry Christmas', 'Wishing you peace, love and joy!'],
  [/birthday|janamdin/i, 'Happy Birthday', 'Wishing you a wonderful year ahead!']
];
// Only posters, cards and wishes get words on them. "a diwali lamp photo" stays a plain photo.
const NEEDS_WORDS = /\b(wish|wishes|greeting|happy|post|poster|banner|flyer|thumbnail|invitation|card)\b/i;

function overlayFor(prompt) {
  if (!NEEDS_WORDS.test(prompt)) return null;
  const q = extractQuotedTexts(prompt);
  if (q.length) return { headline: q[0], line: q.slice(1).join(' ') };
  const f = FESTIVALS.find((x) => x[0].test(prompt));
  if (!f) return null;
  let headline = f[1];
  const year = /\b20\d\d\b/.exec(prompt);
  if (year && headline === 'Happy New Year') headline += ' ' + year[0];
  const from = senderFor(prompt);
  return { headline, line: f[2] + (from ? ' \u2013 From ' + from : '') };
}

// The image model prints any words, names or years it is given, so the background gets ONLY a
// description of scenery. The user's own sentence is never passed on to it.
const SCENES = [
  [/new\s*year|naya\s+saal/i, 'colorful fireworks over a glowing city skyline at night, deep blue sky, golden bokeh'],
  [/independence|15\s*(th\s+)?august|republic|26\s*(th\s+)?january/i, 'Indian tricolour flag waving over river ghats at sunrise, warm golden light'],
  [/diwali|deepavali/i, 'glowing clay diyas, marigold flowers and rangoli, warm golden bokeh at night'],
  [/\bholi\b/i, 'vibrant clouds of colored powder, joyful festive colors'],
  [/birthday|janamdin/i, 'balloons, confetti, a cake with candles and soft party lights'],
  [/christmas/i, 'decorated christmas tree, falling snow, warm window lights'],
  [/\beid\b/i, 'crescent moon, hanging lanterns and a mosque silhouette at dusk']
];

async function backgroundPrompt(prompt) {
  const found = SCENES.find((x) => x[0].test(prompt));
  const fallback = found ? found[1] : 'soft glowing celebration lights on a rich dark gradient';
  const asked = await askGroq(
    'Turn the request into a short English description of background scenery for a painter. Describe only objects, places, colours and light. Never mention words, letters, numbers, years, names, brands, posters, cards, banners or signs. Reply with the description only, under 35 words.',
    prompt, 5000);
  const scene = (asked || fallback).replace(/["\u201c\u201d]/g, '').replace(/\d+/g, ' ')
    .replace(/\b(poster|banner|card|sign|signboard|text|words?|letters?|lettering|greeting|title|logo)\b/gi, ' ')
    .replace(/\s+/g, ' ').trim();
  return ('Cinematic, richly detailed painting of ' + (scene || fallback) +
    '. Pure scenery, plain unmarked surfaces, calm uncluttered lower third.').slice(0, 700);
}

// "... Aviqo AI ki taraf se" -> "Aviqo AI"
function senderFor(prompt) {
  const m = /(?:\b(?:banao|bnao|poster|card|post|wishes|image|images)\b\s+)+(.{2,30}?)\s+ki\s+(?:taraf|tarf)\b/i.exec(prompt);
  return m ? m[1].trim().replace(/\b[a-z]/g, (c) => c.toUpperCase()).replace(/\bAi\b/g, 'AI') : '';
}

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
async function compressImage(dataUrl, maxSide = MAX_SIDE, quality = JPEG_QUALITY) {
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
      .resize({ width: maxSide, height: maxSide, fit: 'inside', withoutEnlargement: true, kernel: 'lanczos3' })
      .flatten({ background: '#ffffff' })
      .jpeg({ quality, mozjpeg: true, chromaSubsampling: quality >= 88 ? '4:4:4' : '4:2:0' })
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
async function callPollinations(key, prompt, size, deadline, model = MODEL, timeoutMs = TIMEOUT_MS) {
  // A random seed gives a new image each time (the default seed is fixed).
  const seed = Math.floor(Math.random() * 2147483647);
  const params = new URLSearchParams({ model, seed: String(seed) });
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
    const timer = setTimeout(() => controller.abort(), Math.min(timeoutMs, left));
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

// Small text-model helper. It costs no credits; on any problem it returns null.
async function askGroq(system, user, ms) {
  const key = (process.env.GROQ_API_KEY || '').trim();
  if (!key || ms < 2000) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.min(ms, 6000));
  try {
    const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + key, 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        model: 'openai/gpt-oss-20b', reasoning_effort: 'low', max_tokens: 600, temperature: 0.7,
        messages: [{ role: 'system', content: system }, { role: 'user', content: user }]
      })
    });
    const d = await r.json();
    const text = r.ok && d.choices && d.choices[0] && d.choices[0].message.content;
    return text ? String(text).trim().slice(0, 500) : null;
  } catch (e) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// The short caption shown under the picture.
function describeImage(prompt, overlay, ms) {
  return askGroq('A picture was just made for the user. Write the caption shown under it: a short title line with one or two emojis, then one or two warm sentences. For a wishes or festival post, write the wish itself. Otherwise say what was asked for; you cannot see the picture, so never claim details that are not in the request. Plain text, under 60 words, same language as the request (Hinglish stays in Roman script).',
    prompt + (overlay ? '\nHeadline on the picture: ' + overlay.headline : ''), ms);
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
  const who = creditKeyFor(req, ip);

  // ---- Plan, daily limit and credits (fail open if the store is down) ----
  let paid = false;
  let counted = false;
  let creditsLeft = null;
  try {
    const plan = await getPlan(who.id);
    paid = !!plan;
    if (plan) {
      const c = await chargePlan(who.id, plan, IMAGE_COST);
      if (c.wait) return res.status(429).json({ error: capMessage(c.wait), resetIn: c.wait });
      if (c.empty) return res.status(402).json({ error: PLAN_EMPTY, credits: 0, upgrade: true });
      creditsLeft = c.left;
      if (c.key) { state.charged = true; state.key = c.key; }
    } else {
      if (who.id && (await imagesToday(who.id)) >= DAILY_IMAGE_LIMIT) {
        return res.status(402).json({
          error: `You have used your ${DAILY_IMAGE_LIMIT} free images for today. Upgrade to a paid plan to keep creating images.`,
          upgrade: true
        });
      }
      creditsLeft = await spendCredits(who.key, IMAGE_COST);
      if (creditsLeft === null) {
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
  // Only pages that can draw text send overlay:true, so other pages keep the old behaviour.
  const overlay = body.overlay === true ? overlayFor(prompt) : null;
  // A poster with no known words gets a clean picture instead of made-up, misspelled lettering.
  const cleanOnly = body.overlay === true && !overlay && NEEDS_WORDS.test(prompt);
  const design = !overlay && !cleanOnly && isDesign(prompt);
  let usedModel = MODEL;
  let result = null;
  let fellBack = false;
  let sizeSent = size;
  if (design) {
    const styled = designPrompt(prompt);
    for (const model of TEXT_MODELS) {
      usedModel = model;
      result = await callPollinations(key, styled, size, deadline, model, DESIGN_TIMEOUT_MS);
      // Try the next model only if this one refused the request or is not available to this key.
      if (result.ok || ![400, 402, 403, 404].includes(result.status)) break;
      console.error('Text model not usable', model, result.status, result.message);
    }
  }
  if (!design || (!result.ok && deadline - Date.now() > 8000)) {
    const finalPrompt = overlay || cleanOnly ? await backgroundPrompt(prompt) : buildPrompt(prompt);
    usedModel = MODEL;
    result = await callPollinations(key, finalPrompt, size, deadline);
    // If the model rejects or fails with a requested size, retry once with its default size. The response says so.
    if (!result.ok && size && result.status === 400) {
      result = await callPollinations(key, finalPrompt, null, deadline);
      fellBack = true;
      sizeSent = null;
    }
  }

  if (!result.ok) {
    if (state.charged) { await refundCredits(state.key, IMAGE_COST); state.charged = false; }
    // The provider error is logged in full (key already removed) so it can be read in Vercel logs.
    console.error('Image provider failed', JSON.stringify({ providerStatus: result.status, message: result.message, model: usedModel, sizeRequested: !!size, fellBack, promptChars: prompt.length }));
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
  const compressed = await compressImage(result.image, design || overlay ? 1024 : MAX_SIDE, design || overlay ? Math.max(JPEG_QUALITY, 90) : JPEG_QUALITY);
  const finalImage = compressed ? compressed.image : result.image;
  const actual = compressed ? { w: compressed.w, h: compressed.h } : providerSize;
  const fromProvider = compressed && compressed.srcW ? { w: compressed.srcW, h: compressed.srcH } : providerSize;

  const sizeApplied = !!sizeSent && !fellBack && !!fromProvider && fromProvider.w === size[0] && fromProvider.h === size[1];
  const description = await describeImage(prompt, overlay, deadline - Date.now());

  return res.status(200).json({
    image: finalImage,
    description,
    overlay,
    model: usedModel,
    counted,
    credits: creditsLeft,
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


// =====================================================================
// VIDEO: the same endpoint also makes short videos (body { kind:'video', ... }), so the project does
// not need an extra Vercel function (the Hobby plan allows only 12).
//   POST { kind:'video', prompt, aspect:'16:9'|'9:16', seconds:2-8, jobId?, user:{email} }
//     200 + video/mp4  the finished video (streamed)
//     202 { pending, jobId }  still being made: the browser asks again with the same jobId
//   GET ?kind=video  returns the video settings.
// Extra env: POLLINATIONS_VIDEO_MODEL (comma list, default seedance,wan,veo), VIDEO_CREDITS (8),
//   VIDEO_DAILY_LIMIT (2), VIDEO_PAID_DAILY_LIMIT (20), VIDEO_MAX_SECONDS (8).
// Credits are charged once, only after the video exists, and never twice for the same jobId.
// =====================================================================
const VIDEO_MAX_PROMPT = 500;
const VIDEO_BUDGET_MS = envNum('VIDEO_BUDGET_MS', 52000, 1000, 56000);   // one call, leaves room under maxDuration
const VIDEO_COST = envNum('VIDEO_CREDITS', 8, 1, 100);
const VIDEO_DAILY_LIMIT = envNum('VIDEO_DAILY_LIMIT', 2, 1, 50);
const PAID_DAILY_LIMIT = envNum('VIDEO_PAID_DAILY_LIMIT', 20, 1, 500);
const VIDEO_MAX_SECONDS = envNum('VIDEO_MAX_SECONDS', 8, 2, 15);
const VIDEO_DEFAULT_SECONDS = 5;
const VIDEO_MODELS = (process.env.POLLINATIONS_VIDEO_MODEL || 'seedance,wan,veo').split(',').map((m) => m.trim()).filter(Boolean);
const VIDEO_ASPECTS = ['16:9', '9:16'];

const videoDayKey = (id) => 'vidday:' + id + ':' + new Date().toISOString().slice(0, 10);
async function videosToday(id) { return Number(await redisCmd(['GET', videoDayKey(id)])) || 0; }
async function countVideo(id) {
  const k = videoDayKey(id);
  const n = Number(await redisCmd(['INCR', k]));
  if (n === 1) await redisCmd(['EXPIRE', k, '90000']);
}

// ---- helpers ----
const VIDEO_JOB_RE = /^[a-f0-9]{16}$/;
const seedFor = (jobId) => parseInt(jobId.slice(0, 8), 16) % 2147483647;   // same job = same request = same video
const snapVeo = (s) => [4, 6, 8].reduce((a, b) => (Math.abs(b - s) < Math.abs(a - s) ? b : a));

function videoCapabilities(key) {
  return {
    enabled: !!(key && key.startsWith('sk_')),
    cost: VIDEO_COST,
    dailyLimit: VIDEO_DAILY_LIMIT,
    aspects: VIDEO_ASPECTS,
    defaultSeconds: VIDEO_DEFAULT_SECONDS,
    maxSeconds: VIDEO_MAX_SECONDS,
    models: VIDEO_MODELS
  };
}

// Asks Pollinations for the video. Tries each model until one accepts the request (4xx = not accepted).
// Resolves { ok:true, response, model } | { ok:false, status, message } | { pending:true } (ran out of time)
async function requestVideo(key, prompt, aspect, seconds, jobId, deadline) {
  const seed = seedFor(jobId);
  const scrub = (t) => String(t || '').split(key).join('[hidden]');
  let last = { status: 502, message: 'The video service did not answer.' };
  for (const model of VIDEO_MODELS) {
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
  if (req.method === 'GET') return res.status(200).json(videoCapabilities(key));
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
  if (prompt.length > VIDEO_MAX_PROMPT) return res.status(400).json({ error: 'The video description is too long. Keep it under 500 characters.' });
  const aspect = VIDEO_ASPECTS.includes(body.aspect) ? body.aspect : '16:9';
  const seconds = Math.min(VIDEO_MAX_SECONDS, Math.max(2, Math.round(Number(body.seconds)) || VIDEO_DEFAULT_SECONDS));
  const askedResume = typeof body.jobId === 'string' && VIDEO_JOB_RE.test(body.jobId);

  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
  const who = creditKeyFor(req, ip);

  // A jobId skips the limit checks only if this server issued it for this same request.
  const jobSig = createHash('sha256').update(JSON.stringify([who.id || 'anon', prompt, aspect, seconds])).digest('hex');
  let resumed = false;
  if (askedResume) {
    try { resumed = (await redisCmd(['GET', 'vjob:' + body.jobId])) === jobSig; }
    catch (e) { resumed = true; }   // store down: fail open, same as the credit checks
  }
  const jobId = resumed ? body.jobId : randomBytes(8).toString('hex');

  // ---- First call only: daily limit and enough credits (fail open if the store is down) ----
  let paid = false;
  let plan = null;
  try {
    plan = await getPlan(who.id);
    paid = !!plan;
    if (!resumed) {
      if (plan) {
        const wait = DAY_CAP[plan.tier] ? Number(await redisCmd(['PTTL', 'daylock:' + who.id])) : 0;
        if (wait > 0) return res.status(429).json({ error: capMessage(wait), resetIn: wait });
        if ((await planLeft(who.id, plan)) < VIDEO_COST) return res.status(402).json({ error: PLAN_EMPTY, credits: 0, upgrade: true });
      }
      if (who.id && (await videosToday(who.id)) >= (paid ? PAID_DAILY_LIMIT : VIDEO_DAILY_LIMIT)) {
        return res.status(402).json({
          error: paid ? 'You reached today\'s video limit. Please try again tomorrow.' : 'You used your ' + VIDEO_DAILY_LIMIT + ' free videos for today. Upgrade to a paid plan to make more.',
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

  if (!resumed) {
    try { await redisCmd(['SET', 'vjob:' + jobId, jobSig, 'EX', '7200']); } catch (e) { console.error('Could not save the video job'); }
  }

  const deadline = Date.now() + VIDEO_BUDGET_MS;
  const result = await requestVideo(key, prompt, aspect, seconds, jobId, deadline);

  if (result.pending) return res.status(202).json({ pending: true, jobId });
  if (!result.ok) {
    console.error('Video provider failed', JSON.stringify({ status: result.status, message: result.message, models: VIDEO_MODELS, seconds, aspect }));
    // Owner-only problems (empty Pollinations balance, bad key) are logged above; visitors get a short, calm message.
    if (result.status === 402) return res.status(503).json({ error: 'Video creation is temporarily unavailable. Please try again later.', code: 'provider_balance' });
    if (result.status === 401 || result.status === 403) return res.status(503).json({ error: 'Video creation is temporarily unavailable. Please try again later.', code: 'provider_auth' });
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
      if (plan) {
        const c = await chargePlan(who.id, plan, VIDEO_COST);
        if (c.key) { state.charged = true; state.key = c.key; left = c.left; }
      } else {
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


async function wantsVideo(req) {
  if (req.method === 'GET') return !!(req.query && req.query.kind === 'video');
  if (req.method !== 'POST') return false;
  let b = req.body;
  if (typeof b === 'string') { try { b = JSON.parse(b); } catch (e) { b = null; } }
  return !!(b && typeof b === 'object' && b.kind === 'video');
}

export default async function handler(req, res) {
  if (await wantsVideo(req)) {
    const vstate = { charged: false, key: null, claimed: false, jobId: null };
    try {
      return await handleVideo(req, res, vstate);
    } catch (err) {
      console.error('video crashed', err && err.stack ? err.stack : (err && err.message));
      if (!res.headersSent) return res.status(500).json({ error: 'Video creation failed on the server. Please try again.', code: 'server_error' });
      try { res.destroy(err); } catch (e) { /* ignore */ }
      return;
    }
  }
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
