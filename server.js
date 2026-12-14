// Minimal RSS reader backend: serves the PWA, fetches/parses feeds, translates via OpenAI.
import http from 'node:http';
import fs from 'node:fs/promises';
import fss from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { XMLParser } from 'fast-xml-parser';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(ROOT, 'public');
/* ----------------------------- env loading ----------------------------- */
// Reads env.txt / .env. Accepts KEY=VALUE, KEY: VALUE, or a bare "sk-..." key line.
function loadEnv() {
  for (const name of ['.env', 'env.txt']) {
    const file = path.join(ROOT, name);
    if (!fss.existsSync(file)) continue;
    for (let line of fss.readFileSync(file, 'utf8').split(/\r?\n/)) {
      line = line.trim();
      if (!line || line.startsWith('#')) continue;
      const m = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*[=:]\s*(.*)$/);
      if (m) {
        const val = m[2].trim().replace(/^(['"])(.*)\1$/, '$2');
        // Empty values (e.g. "OPENAI_MODEL=") mean "not set" so other files/defaults still apply.
        if (val !== '' && !process.env[m[1]]) process.env[m[1]] = val;
      } else if (/^sk-[\w-]+$/.test(line) && !process.env.OPENAI_API_KEY) {
        process.env.OPENAI_API_KEY = line;
      }
    }
  }
  if (!process.env.OPENAI_API_KEY) {
    const k = Object.keys(process.env).find((k) => /OPENAI/i.test(k) && /KEY/i.test(k))
      || Object.keys(process.env).find((k) => /^sk-/.test(process.env[k] || ''));
    if (k) process.env.OPENAI_API_KEY = process.env[k];
  }
}
loadEnv();
// DATA_DIR lets a cloud deploy point this at a persistent volume (e.g. /data).
const DATA = path.resolve(ROOT, process.env.DATA_DIR || 'data');
const CONFIG_FILE = path.join(DATA, 'feeds.json');
const TR_FILE = path.join(DATA, 'translations.json');
fss.mkdirSync(DATA, { recursive: true });
// 3000 is commonly taken by Docker/WSL on Windows, so default to something quieter.
const PORT = Number(process.env.PORT) || 8787;
const OPENAI_KEY = process.env.OPENAI_API_KEY || '';
// Translation uses OpenAI's cheapest tier ("nano"). Model names get retired, so unless
// OPENAI_MODEL is set we pick the newest nano text model the key can access at startup.
let MODEL = process.env.OPENAI_MODEL || '';
let FALLBACK_MODEL = 'gpt-4.1-nano';

async function pickModel() {
  if (MODEL || !OPENAI_KEY) return;
  try {
    const res = await fetch('https://api.openai.com/v1/models', {
      headers: { Authorization: `Bearer ${OPENAI_KEY}` },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const { data } = await res.json();
    const text = data.filter((m) => /^gpt-[\d.]+-nano(-\d{4}-\d{2}-\d{2})?$/.test(m.id));
    // Prefer the undated alias of the newest family.
    text.sort((a, b) => b.created - a.created || a.id.length - b.id.length);
    const newestFamily = text[0]?.id.replace(/-\d{4}-\d{2}-\d{2}$/, '');
    MODEL = text.find((m) => m.id === newestFamily)?.id || text[0]?.id || FALLBACK_MODEL;
    FALLBACK_MODEL = text.map((m) => m.id).find((id) => id !== MODEL && !/\d{4}-\d{2}-\d{2}$/.test(id)) || FALLBACK_MODEL;
  } catch (e) {
    console.warn(`[translate] couldn't list models (${e.message}); using ${FALLBACK_MODEL}`);
    MODEL = FALLBACK_MODEL;
  }
}
await pickModel();

/* ------------------------------ helpers ------------------------------ */
const sha = (s) => crypto.createHash('sha1').update(s).digest('hex');
const slug = (s) => s.toLowerCase().normalize('NFKD').replace(/[^\w]+/g, '-').replace(/^-|-$/g, '') || sha(s).slice(0, 8);

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', hellip: '…', mdash: '—', ndash: '–', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“' };
function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) => {
    if (e[0] === '#') {
      const n = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      try { return String.fromCodePoint(n); } catch { return m; }
    }
    return ENT[e.toLowerCase()] ?? m;
  });
}
function stripHtml(html) {
  return decodeEntities(String(html || '')
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>|<\/p>/gi, ' ')
    .replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ').trim();
}
const truncate = (s, n) => (s.length > n ? s.slice(0, n).replace(/\s+\S*$/, '') + '…' : s);

/* ------------------------------ config ------------------------------ */
const NON_EN_HINT = /deutschlandfunk|tagesschau|zdf|münchen|muenchen|mucbook|glockenbach/i; // Persian/Iran feeds are read untranslated

function parseOpml(xml) {
  const p = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '', isArray: (n) => n === 'outline' });
  const body = p.parse(xml)?.opml?.body;
  const categories = [];
  const getCat = (name) => {
    let c = categories.find((c) => c.name === name);
    if (!c) categories.push((c = { id: slug(name), name, feeds: [] }));
    return c;
  };
  const addFeed = (cat, o) => {
    const url = o.xmlUrl;
    if (!url || cat.feeds.some((f) => f.url === url)) return;
    const title = decodeEntities(o.title || o.text || url).replace(/[‪-‮]/g, '');
    const translate = o.translate != null ? String(o.translate) === 'true' : NON_EN_HINT.test(title + ' ' + url);
    cat.feeds.push({ id: sha(url).slice(0, 10), title, url, translate, explicitTranslate: o.translate != null });
  };
  for (const o of body?.outline || []) {
    if (o.xmlUrl) addFeed(getCat('Uncategorized'), o);
    else for (const f of o.outline || []) addFeed(getCat(decodeEntities(o.title || o.text || 'Untitled')), f);
  }
  return categories;
}

async function loadConfig() {
  try {
    return JSON.parse(await fs.readFile(CONFIG_FILE, 'utf8'));
  } catch {
    // First run: seed from the OPML file sitting in the project folder.
    const opml = (await fs.readdir(ROOT)).find((f) => f.toLowerCase().endsWith('.opml'));
    const categories = opml ? parseOpml(await fs.readFile(path.join(ROOT, opml), 'utf8')) : [];
    const cfg = { categories };
    await saveConfig(cfg);
    console.log(`Seeded ${categories.length} categories from ${opml || '(no OPML found)'}`);
    return cfg;
  }
}
async function saveConfig(cfg) {
  await fs.mkdir(DATA, { recursive: true });
  await fs.writeFile(CONFIG_FILE, JSON.stringify(cfg, null, 2));
}
let config = await loadConfig();

function toOpml(cfg) {
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
  const cats = cfg.categories.map((c) =>
    `    <outline text="${esc(c.name)}" title="${esc(c.name)}">\n` +
    c.feeds.map((f) => `      <outline type="rss" text="${esc(f.title)}" title="${esc(f.title)}" xmlUrl="${esc(f.url)}" translate="${!!f.translate}" />`).join('\n') +
    '\n    </outline>').join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<opml version="1.0">\n  <head><title>Reader subscriptions</title></head>\n  <body>\n${cats}\n  </body>\n</opml>\n`;
}

/* ---------------------------- feed parsing ---------------------------- */
const xml = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  textNodeName: '#text',
  processEntities: true,
  htmlEntities: true,
  isArray: (n) => ['item', 'entry', 'link', 'media:content', 'media:thumbnail', 'enclosure'].includes(n),
});
const txt = (v) => {
  if (v == null) return '';
  if (Array.isArray(v)) return txt(v[0]);
  if (typeof v === 'object') return txt(v['#text'] ?? '');
  return String(v).trim();
};
const firstImg = (html) => html.match(/<img[^>]+src=["']([^"']+)["']/i)?.[1] || '';

function pickImage(it, html) {
  for (const m of [...(it['media:content'] || []), ...(it['media:group']?.['media:content'] || [])]) {
    const u = m['@_url'];
    if (u && (m['@_medium'] === 'image' || /^image\//.test(m['@_type'] || '') || /\.(jpe?g|png|webp|gif|avif)(\?|$)/i.test(u))) return u;
  }
  const th = it['media:thumbnail']?.[0]?.['@_url'] || it['media:group']?.['media:thumbnail']?.[0]?.['@_url'];
  if (th) return th;
  for (const e of it.enclosure || []) if (/^image\//.test(e['@_type'] || '') && e['@_url']) return e['@_url'];
  if (it['itunes:image']?.['@_href']) return it['itunes:image']['@_href'];
  return firstImg(html);
}

function parseFeed(body, feed) {
  const doc = xml.parse(body);
  const channel = doc.rss?.channel || doc['rdf:RDF']?.channel || doc.feed || {};
  const raw = doc.rss?.channel?.item || doc['rdf:RDF']?.item || doc.feed?.entry || [];
  const items = (Array.isArray(raw) ? raw : [raw]).slice(0, 80).map((it) => {
    let link = '';
    for (const l of it.link || []) {
      if (typeof l === 'string') { link = l; break; }
      if (l['@_href'] && (!l['@_rel'] || l['@_rel'] === 'alternate')) { link = l['@_href']; break; }
      if (!link && l['#text']) link = l['#text'];
    }
    if (!link && /^https?:/.test(txt(it.guid))) link = txt(it.guid);
    const summaryHtml = txt(it.description) || txt(it.summary) || '';
    const contentHtml = txt(it['content:encoded']) || txt(it.content) || summaryHtml;
    const dateStr = txt(it.pubDate) || txt(it['dc:date']) || txt(it.published) || txt(it.updated);
    const date = Date.parse(dateStr) || 0;
    const title = stripHtml(txt(it.title)) || '(untitled)';
    return {
      id: sha(feed.id + (txt(it.guid) || txt(it.id) || link || title)).slice(0, 16),
      feedId: feed.id,
      title,
      link,
      date,
      author: stripHtml(txt(it['dc:creator']) || txt(it.author?.name) || txt(it.author)),
      summary: truncate(stripHtml(summaryHtml || contentHtml), 300),
      content: contentHtml.slice(0, 80000),
      image: pickImage(it, contentHtml + summaryHtml),
    };
  });
  return {
    title: stripHtml(txt(channel.title)),
    language: txt(channel.language) || txt(doc.feed?.['@_xml:lang']),
    items,
  };
}

const feedCache = new Map(); // url -> { time, data }
const FEED_TTL = 10 * 60 * 1000;

async function fetchText(url) {
  const res = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125 Mobile Safari/537.36 RSSReader',
      Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.8',
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const buf = new Uint8Array(await res.arrayBuffer());
  const head = new TextDecoder('latin1').decode(buf.slice(0, 200));
  const charset = (res.headers.get('content-type') || '').match(/charset=([\w-]+)/i)?.[1]
    || head.match(/encoding=["']([\w-]+)["']/i)?.[1] || 'utf-8';
  try { return new TextDecoder(charset).decode(buf); } catch { return new TextDecoder().decode(buf); }
}

async function getFeed(feed, refresh) {
  const hit = feedCache.get(feed.url);
  if (hit && !refresh && Date.now() - hit.time < FEED_TTL) return hit.data;
  const data = parseFeed(await fetchText(feed.url), feed);
  feedCache.set(feed.url, { time: Date.now(), data });
  return data;
}

/* ----------------------------- translation ----------------------------- */
// Only the last 24h of articles is shown, so translations older than 48h are dead weight.
const KEEP_MS = 24 * 3600e3;
const TR_TTL = 48 * 3600e3;
let trCache = {}; // key -> [translation, savedAt]
try { trCache = JSON.parse(fss.readFileSync(TR_FILE, 'utf8')); } catch {}
for (const k in trCache) if (!Array.isArray(trCache[k])) trCache[k] = [trCache[k], Date.now()]; // old format
const trGet = (k) => trCache[k]?.[0];
const trSet = (k, v) => { trCache[k] = [v, Date.now()]; };
function pruneTr() {
  const cutoff = Date.now() - TR_TTL;
  let n = 0;
  for (const k in trCache) if (trCache[k][1] < cutoff) { delete trCache[k]; n++; }
  if (n) { console.log(`[translate] pruned ${n} old translations`); saveTr(); }
}
setInterval(pruneTr, 3600e3).unref();
let trSaveTimer;
const saveTr = () => {
  clearTimeout(trSaveTimer);
  trSaveTimer = setTimeout(() => fs.writeFile(TR_FILE, JSON.stringify(trCache)).catch(() => {}), 2000);
};
const inflight = new Map();

const SYSTEM_PROMPT = (html) =>
  'You are a professional news translator. Translate every string in the "texts" array into fluent, natural English. ' +
  'Preserve meaning, names, numbers and tone. If a string is already English, return it unchanged. ' +
  (html ? 'Strings may contain inline HTML; keep every tag and attribute exactly as-is and translate only the human-readable text. ' : '') +
  'Respond with JSON only: {"texts": [...]} with exactly the same number of items, in the same order.';

// Reasoning models translate fastest/cheapest with the lowest effort; which value is accepted
// differs between generations, so we learn it per model ('minimal' -> 'none' -> omitted).
const effortFor = new Map();
const EFFORTS = ['minimal', 'none', null];

// One JSON-mode chat call. Handles retired models and the reasoning-effort differences between generations.
async function chatJSON(system, user) {
  const model = MODEL;
  const body = {
    model,
    messages: [{ role: 'system', content: system }, { role: 'user', content: JSON.stringify(user) }],
    response_format: { type: 'json_object' },
  };
  const effort = effortFor.has(model) ? effortFor.get(model) : /^(gpt-5|o\d)/.test(model) ? 'minimal' : null;
  if (effort) body.reasoning_effort = effort;
  const res = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${OPENAI_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(90000),
  });
  if (!res.ok) {
    const err = await res.text();
    if (res.status === 400 && /reasoning/i.test(err) && effort) {
      effortFor.set(model, EFFORTS[EFFORTS.indexOf(effort) + 1] ?? null);
      return chatJSON(system, user);
    }
    if ((res.status === 404 || res.status === 400) && /model/i.test(err) && model !== FALLBACK_MODEL) {
      console.warn(`[openai] ${model} unavailable, switching to ${FALLBACK_MODEL}: ${err.slice(0, 200)}`);
      MODEL = FALLBACK_MODEL;
      return chatJSON(system, user);
    }
    throw new Error(`OpenAI ${res.status}: ${err.slice(0, 300)}`);
  }
  if (effort !== undefined) effortFor.set(model, effort);
  const json = await res.json();
  return JSON.parse(json.choices[0].message.content);
}

async function callOpenAI(texts, html) {
  const out = (await chatJSON(SYSTEM_PROMPT(html), { texts })).texts;
  if (!Array.isArray(out) || out.length !== texts.length) throw new Error('Translation length mismatch');
  return out.map(String);
}

async function translateBatch(texts, html) {
  try {
    return await callOpenAI(texts, html);
  } catch (e) {
    if (texts.length === 1) throw e;
    // Model miscounted? Split and retry.
    const mid = Math.ceil(texts.length / 2);
    return [...(await translateBatch(texts.slice(0, mid), html)), ...(await translateBatch(texts.slice(mid), html))];
  }
}

async function translateAll(texts, html) {
  const keyOf = (t) => sha((html ? 'h:' : 't:') + t);
  const result = new Array(texts.length);
  const todo = [];
  texts.forEach((t, i) => {
    const k = keyOf(t);
    if (!t.trim()) result[i] = t;
    else if (trGet(k) !== undefined) result[i] = trGet(k);
    else if (inflight.has(k)) result[i] = inflight.get(k);
    else if (!todo.some((x) => x.k === k)) todo.push({ t, k });
  });

  // Chunk by count and size, run a few chunks in parallel.
  const chunks = [];
  let cur = [], size = 0;
  for (const x of todo) {
    if (cur.length && (cur.length >= 25 || size + x.t.length > 6000)) { chunks.push(cur); cur = []; size = 0; }
    cur.push(x); size += x.t.length;
  }
  if (cur.length) chunks.push(cur);

  const queue = [...chunks];
  const workers = Array.from({ length: Math.min(4, queue.length) }, async () => {
    while (queue.length) {
      const chunk = queue.shift();
      const p = translateBatch(chunk.map((x) => x.t), html);
      // Derived promises for concurrent requests; swallow here so a failure can't crash the process.
      chunk.forEach((x, j) => inflight.set(x.k, p.then((r) => r[j], () => x.t)));
      try {
        const out = await p;
        chunk.forEach((x, j) => trSet(x.k, out[j]));
        saveTr();
      } finally {
        chunk.forEach((x) => inflight.delete(x.k));
      }
    }
  });
  await Promise.all(workers);
  const resolved = await Promise.all(texts.map((t, i) => result[i] ?? trGet(keyOf(t)) ?? inflight.get(keyOf(t)) ?? t));
  return resolved;
}
const cachedTr = (t) => trGet(sha('t:' + t));
setTimeout(pruneTr, 5000); // after saveTr is defined

/* ------------------------------ HTTP layer ------------------------------ */
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.webmanifest': 'application/manifest+json',
};
const send = (res, code, data, type = 'application/json; charset=utf-8') => {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
  res.end(typeof data === 'string' || Buffer.isBuffer(data) ? data : JSON.stringify(data));
};
const readBody = (req) => new Promise((resolve, reject) => {
  let size = 0; const chunks = [];
  req.on('data', (c) => { size += c.length; if (size > 4e6) { reject(new Error('Body too large')); req.destroy(); } else chunks.push(c); });
  req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  req.on('error', reject);
});

const routes = {
  'GET /api/config': async () => ({ ...config, translation: { enabled: !!OPENAI_KEY, model: MODEL }, auth: !!process.env.APP_PASSWORD }),

  'PUT /api/config': async (req) => {
    const next = JSON.parse(await readBody(req));
    if (!Array.isArray(next.categories)) throw Object.assign(new Error('Invalid config'), { status: 400 });
    config = {
      categories: next.categories.map((c) => ({
        id: String(c.id || slug(c.name)), name: String(c.name),
        feeds: (c.feeds || []).map((f) => ({ id: String(f.id || sha(f.url).slice(0, 10)), title: String(f.title || f.url), url: String(f.url), translate: !!f.translate })),
      })),
    };
    await saveConfig(config);
    return config;
  },

  'GET /api/category': async (req, url) => {
    const cat = config.categories.find((c) => c.id === url.searchParams.get('id'));
    if (!cat) throw Object.assign(new Error('Unknown category'), { status: 404 });
    const refresh = url.searchParams.has('refresh');
    const errors = [];
    const lists = await Promise.all(cat.feeds.map(async (f) => {
      try {
        const data = await getFeed(f, refresh);
        return data.items.map((it) => {
          if (!f.translate) return it;
          const t = cachedTr(it.title), s = cachedTr(it.summary);
          return t !== undefined && s !== undefined ? { ...it, tr: { title: t, summary: s } } : it;
        });
      } catch (e) {
        errors.push({ feedId: f.id, title: f.title, error: e.message });
        return [];
      }
    }));
    // Hard 24h window: older (or undated) articles are dropped entirely.
    const since = Date.now() - KEEP_MS;
    const items = lists.flat().filter((it) => it.date >= since && it.date <= Date.now() + 3600e3).sort((a, b) => b.date - a.date).slice(0, 400);
    return { items, errors };
  },

  'GET /api/probe': async (req, url) => {
    const feedUrl = url.searchParams.get('url');
    const data = parseFeed(await fetchText(feedUrl), { id: 'probe' });
    if (!data.items.length && !data.title) throw Object.assign(new Error('No feed found at that URL'), { status: 422 });
    return { title: data.title, language: data.language, count: data.items.length };
  },

  'POST /api/translate': async (req) => {
    if (!OPENAI_KEY) throw Object.assign(new Error('No OpenAI API key configured'), { status: 503 });
    const { texts, html } = JSON.parse(await readBody(req));
    if (!Array.isArray(texts) || texts.length > 400) throw Object.assign(new Error('Bad request'), { status: 400 });
    return { texts: await translateAll(texts.map((t) => String(t).slice(0, 8000)), !!html) };
  },

  // Parses an uploaded OPML (never stored) and files each new feed into one of the user's
  // existing categories using the LLM. Without a key / categories, falls back to the OPML folders.
  'POST /api/import-opml': async (req) => {
    let imported;
    try { imported = parseOpml(await readBody(req)); } catch { imported = []; }
    const known = new Set(config.categories.flatMap((c) => c.feeds.map((f) => f.url)));
    const fresh = [];
    for (const c of imported) for (const f of c.feeds) {
      if (known.has(f.url)) continue;
      known.add(f.url);
      fresh.push({ ...f, folder: c.name });
    }
    const total = imported.reduce((n, c) => n + c.feeds.length, 0);
    if (!total) throw Object.assign(new Error('No feeds found in that file'), { status: 422 });

    const added = [];
    const place = (feed, catName, translate) => {
      let cat = config.categories.find((c) => c.name.toLowerCase() === catName.toLowerCase());
      if (!cat) config.categories.push((cat = { id: `${slug(catName)}-${Date.now().toString(36)}`, name: catName, feeds: [] }));
      cat.feeds.push({ id: feed.id, title: feed.title, url: feed.url, translate: !!translate });
      added.push({ title: feed.title, category: cat.name });
    };

    if (OPENAI_KEY && config.categories.length && fresh.length) {
      const cats = config.categories.map((c) => ({ name: c.name, examples: c.feeds.slice(0, 8).map((f) => f.title) }));
      const system =
        'You organize RSS feeds for one reader. Assign every new feed to the single best-fitting category from the ' +
        'existing list, using its title, URL/domain and the folder it came from. Use only the exact existing category names. ' +
        'Also set "translate": true only if the feed is mainly published in a language other than English or Persian ' +
        '(the reader reads both natively; e.g. German feeds need translation, Persian ones do not). ' +
        'Respond with JSON only: {"assign":[{"i":<index>,"category":"<existing name>","translate":<bool>}]} with one entry per feed.';
      for (let start = 0; start < fresh.length; start += 50) {
        const batch = fresh.slice(start, start + 50);
        const out = await chatJSON(system, {
          categories: cats,
          feeds: batch.map((f, i) => ({ i, title: f.title, url: f.url, folder: f.folder })),
        });
        const byIndex = new Map((out.assign || []).map((a) => [Number(a.i), a]));
        // A feed's declared <language> beats the model's guess for the translate flag.
        const langs = await Promise.all(batch.map((f) => getFeed(f).then((d) => d.language.toLowerCase(), () => '')));
        batch.forEach((f, i) => {
          const a = byIndex.get(i);
          const valid = a && config.categories.some((c) => c.name === a.category);
          const lang = langs[i];
          const translate = f.explicitTranslate ? f.translate : lang ? !/^(en|fa)\b/.test(lang) : a ? !!a.translate : f.translate;
          place(f, valid ? a.category : config.categories[0].name, translate);
        });
      }
    } else {
      for (const f of fresh) place(f, f.folder, f.translate);
    }

    await saveConfig(config);
    return { categories: config.categories, summary: { added, skipped: total - fresh.length } };
  },

  'GET /api/opml': async (req, url, res) => {
    res.writeHead(200, { 'Content-Type': 'text/x-opml; charset=utf-8', 'Content-Disposition': `attachment; filename="reader-subscriptions-${new Date().toISOString().slice(0, 10)}.opml"` });
    res.end(toOpml(config));
  },
};

async function serveStatic(res, pathname) {
  let file = path.normalize(path.join(PUBLIC, decodeURIComponent(pathname)));
  if (!file.startsWith(PUBLIC)) return send(res, 403, 'Forbidden', 'text/plain');
  try {
    if ((await fs.stat(file)).isDirectory()) file = path.join(file, 'index.html');
  } catch {
    file = path.join(PUBLIC, 'index.html'); // SPA fallback
  }
  try {
    send(res, 200, await fs.readFile(file), MIME[path.extname(file)] || 'application/octet-stream');
  } catch {
    send(res, 404, 'Not found', 'text/plain');
  }
}

process.on('unhandledRejection', (e) => console.error('[unhandled]', e?.message || e));

/* -------------------------------- auth -------------------------------- */
// Set APP_PASSWORD when the app is reachable from the internet; it guards every /api route
// (and therefore your OpenAI key). Sessions are a signed cookie, so no server-side state.
const APP_PASSWORD = process.env.APP_PASSWORD || '';
const SESSION = crypto.createHmac('sha256', `reader:${APP_PASSWORD}`).update('session-v1').digest('hex');
const COOKIE = 'reader_session';
const failures = new Map(); // ip -> { n, until }

function isAuthed(req) {
  if (!APP_PASSWORD) return true;
  const got = (req.headers.cookie || '').match(new RegExp(`(?:^|;\\s*)${COOKIE}=([a-f0-9]{64})`))?.[1];
  return !!got && crypto.timingSafeEqual(Buffer.from(got), Buffer.from(SESSION));
}
function setSession(req, res, value, maxAge) {
  const secure = req.headers['x-forwarded-proto'] === 'https' || req.socket.encrypted ? '; Secure' : '';
  res.setHeader('Set-Cookie', `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`);
}
routes['POST /api/login'] = async (req, url, res) => {
  const ip = req.headers['x-forwarded-for']?.split(',')[0].trim() || req.socket.remoteAddress;
  const f = failures.get(ip);
  if (f && f.n >= 5 && Date.now() < f.until) throw Object.assign(new Error('Too many attempts — try again in a few minutes'), { status: 429 });
  const { password = '' } = JSON.parse((await readBody(req)) || '{}');
  const a = crypto.createHash('sha256').update(String(password)).digest();
  const b = crypto.createHash('sha256').update(APP_PASSWORD).digest();
  if (!APP_PASSWORD || !crypto.timingSafeEqual(a, b)) {
    const n = (f && Date.now() < f.until ? f.n : 0) + 1;
    failures.set(ip, { n, until: Date.now() + 15 * 60e3 });
    throw Object.assign(new Error('Wrong password'), { status: 401 });
  }
  failures.delete(ip);
  setSession(req, res, SESSION, 365 * 86400);
  return { ok: true };
};
routes['POST /api/logout'] = async (req, url, res) => {
  setSession(req, res, '', 0);
  return { ok: true };
};

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://local');
  const handler = routes[`${req.method} ${url.pathname}`];
  if (!handler) return serveStatic(res, url.pathname);
  if (url.pathname !== '/api/login' && !isAuthed(req)) return send(res, 401, { error: 'auth' });
  try {
    const out = await handler(req, url, res);
    if (!res.headersSent) send(res, 200, out);
  } catch (e) {
    console.error(`[${req.method} ${url.pathname}]`, e.message);
    if (!res.headersSent) send(res, e.status || 500, { error: e.message });
  }
}).on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.error(`\nPort ${PORT} is already in use (another app, or the reader is already running).\nSet a different PORT in .env, e.g. PORT=8788, and run npm start again.\n`);
    process.exit(1);
  }
  throw e;
}).listen(PORT, '::', () => { // '::' = all IPv6 + IPv4 interfaces, so "localhost" works either way
  const lan = Object.values(os.networkInterfaces()).flat().find((i) => i?.family === 'IPv4' && !i.internal)?.address;
  console.log(`RSS reader running:\n  Local:   http://localhost:${PORT}\n  Network: ${lan ? `http://${lan}:${PORT}` : '(none)'}`);
  console.log(`Translation: ${OPENAI_KEY ? `enabled (${MODEL})` : 'DISABLED — no OPENAI_API_KEY found in env.txt/.env'}`);
});
