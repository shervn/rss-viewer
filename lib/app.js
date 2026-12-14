// Reader core: feeds, translation, sources, auth, static files.
// Platform-neutral: takes a plain request object and returns a plain response object, so the
// same code runs behind node:http (server.js) and AWS Lambda (lambda.js).
//
//   request  = { method, path, query: URLSearchParams, headers, cookie, body, ip, secure }
//   response = { status, headers, body, cookies? }
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { XMLParser } from 'fast-xml-parser';

const KEEP_MS = 24 * 3600e3; // only articles from the last 24h are served
const FEED_TTL = 10 * 60e3;  // in-memory feed cache

/* ------------------------------ helpers ------------------------------ */
const sha = (s) => crypto.createHash('sha1').update(s).digest('hex');
const slug = (s) => s.toLowerCase().normalize('NFKD').replace(/[^\w]+/g, '-').replace(/^-|-$/g, '') || sha(s).slice(0, 8);
const httpError = (status, message) => Object.assign(new Error(message), { status });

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

/* ------------------------------ OPML ------------------------------ */

function parseOpml(xmlText) {
  const p = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '', isArray: (n) => n === 'outline' });
  const body = p.parse(xmlText)?.opml?.body;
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
    // Exports from this app carry translate="true|false"; otherwise the importer decides from the feed's language.
    const translate = o.translate != null && String(o.translate) === 'true';
    cat.feeds.push({ id: sha(url).slice(0, 10), title, url, translate, explicitTranslate: o.translate != null });
  };
  for (const o of body?.outline || []) {
    if (o.xmlUrl) addFeed(getCat('Uncategorized'), o);
    else for (const f of o.outline || []) addFeed(getCat(decodeEntities(o.title || o.text || 'Untitled')), f);
  }
  return categories;
}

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
    const title = stripHtml(txt(it.title)) || '(untitled)';
    return {
      id: sha(feed.id + (txt(it.guid) || txt(it.id) || link || title)).slice(0, 16),
      feedId: feed.id,
      title,
      link,
      date: Date.parse(dateStr) || 0,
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

/* ------------------------------ static files ------------------------------ */
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2', '.ttf': 'font/ttf',
};

/* ================================ app ================================ */
export async function createApp({ storage, publicDir, env = process.env }) {
  const OPENAI_KEY = env.OPENAI_API_KEY || '';
  const APP_PASSWORD = env.APP_PASSWORD || '';
  // Languages the reader reads natively (ISO codes, e.g. "en,fa"): feeds in these aren't auto-marked for translation.
  const NATIVE = (env.NATIVE_LANGUAGES || 'en').split(',').map((c) => c.trim().toLowerCase()).filter(Boolean);
  const langName = (c) => { try { return new Intl.DisplayNames(['en'], { type: 'language' }).of(c) || c; } catch { return c; } };
  const NATIVE_NAMES = NATIVE.map(langName);
  const isNative = (lang) => NATIVE.some((c) => lang === c || lang.startsWith(c + '-'));
  let MODEL = env.OPENAI_MODEL || '';
  let FALLBACK_MODEL = 'gpt-4.1-nano';

  /* ---------- model choice: newest "nano" (cheapest tier) unless OPENAI_MODEL is set ---------- */
  if (!MODEL && OPENAI_KEY) {
    try {
      const res = await fetch('https://api.openai.com/v1/models', { headers: { Authorization: `Bearer ${OPENAI_KEY}` }, signal: AbortSignal.timeout(8000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const nano = (await res.json()).data.filter((m) => /^gpt-[\d.]+-nano(-\d{4}-\d{2}-\d{2})?$/.test(m.id));
      nano.sort((a, b) => b.created - a.created || a.id.length - b.id.length);
      const family = nano[0]?.id.replace(/-\d{4}-\d{2}-\d{2}$/, '');
      MODEL = nano.find((m) => m.id === family)?.id || nano[0]?.id || FALLBACK_MODEL;
      FALLBACK_MODEL = nano.map((m) => m.id).find((id) => id !== MODEL && !/\d{4}-\d{2}-\d{2}$/.test(id)) || FALLBACK_MODEL;
    } catch (e) {
      console.warn(`[translate] couldn't list models (${e.message}); using ${FALLBACK_MODEL}`);
      MODEL = FALLBACK_MODEL;
    }
  }

  /* ---------- config ---------- */
  const getConfig = async () => (await storage.getConfig()) || { categories: [] };

  /* ---------- feeds ---------- */
  const feedCache = new Map(); // url -> { time, data }  (survives between warm Lambda invocations)
  async function getFeed(feed, refresh) {
    const hit = feedCache.get(feed.url);
    if (hit && !refresh && Date.now() - hit.time < FEED_TTL) return hit.data;
    const data = parseFeed(await fetchText(feed.url), feed);
    feedCache.set(feed.url, { time: Date.now(), data });
    return data;
  }

  /* ---------- OpenAI ---------- */
  // Reasoning models are cheapest/fastest at the lowest effort; the accepted value differs by generation.
  const effortFor = new Map();
  const EFFORTS = ['minimal', 'none', null];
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
      signal: AbortSignal.timeout(50000),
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
    effortFor.set(model, effort);
    return JSON.parse((await res.json()).choices[0].message.content);
  }

  /* ---------- translation ---------- */
  const SYSTEM_PROMPT = (html) =>
    'You are a professional news translator. Translate every string in the "texts" array into fluent, natural English. ' +
    'Preserve meaning, names, numbers and tone. If a string is already English, return it unchanged. ' +
    (html ? 'Strings may contain inline HTML; keep every tag and attribute exactly as-is and translate only the human-readable text. ' : '') +
    'Respond with JSON only: {"texts": [...]} with exactly the same number of items, in the same order.';

  async function translateBatch(texts, html) {
    try {
      const out = (await chatJSON(SYSTEM_PROMPT(html), { texts })).texts;
      if (!Array.isArray(out) || out.length !== texts.length) throw new Error('Translation length mismatch');
      return out.map(String);
    } catch (e) {
      if (texts.length === 1) throw e;
      const mid = Math.ceil(texts.length / 2); // model miscounted? split and retry
      return [...(await translateBatch(texts.slice(0, mid), html)), ...(await translateBatch(texts.slice(mid), html))];
    }
  }

  // Small in-memory memo in front of storage (keeps warm Lambdas from re-reading DynamoDB).
  const memo = new Map();
  const remember = (k, v) => { if (memo.size > 20000) memo.clear(); memo.set(k, v); };
  async function lookupTranslations(keys) {
    const out = new Map();
    const missing = [];
    for (const k of keys) memo.has(k) ? out.set(k, memo.get(k)) : missing.push(k);
    if (missing.length) for (const [k, v] of await storage.getTranslations(missing)) { out.set(k, v); remember(k, v); }
    return out;
  }
  const keyOf = (t, html) => sha((html ? 'h:' : 't:') + t);

  const inflight = new Map();
  async function translateAll(texts, html) {
    const keys = texts.map((t) => keyOf(t, html));
    const known = await lookupTranslations([...new Set(keys)]);
    const todo = [];
    const seen = new Set();
    texts.forEach((t, i) => {
      const k = keys[i];
      if (!t.trim() || known.has(k) || inflight.has(k) || seen.has(k)) return;
      seen.add(k);
      todo.push({ t, k });
    });

    const chunks = [];
    let cur = [], size = 0;
    for (const x of todo) {
      if (cur.length && (cur.length >= 25 || size + x.t.length > 6000)) { chunks.push(cur); cur = []; size = 0; }
      cur.push(x); size += x.t.length;
    }
    if (cur.length) chunks.push(cur);

    const queue = [...chunks];
    await Promise.all(Array.from({ length: Math.min(4, queue.length) }, async () => {
      while (queue.length) {
        const part = queue.shift();
        const p = translateBatch(part.map((x) => x.t), html);
        part.forEach((x, j) => inflight.set(x.k, p.then((r) => r[j], () => x.t)));
        try {
          const out = await p;
          part.forEach((x, j) => { known.set(x.k, out[j]); remember(x.k, out[j]); });
          await storage.putTranslations(part.map((x, j) => [x.k, out[j]]));
        } finally {
          part.forEach((x) => inflight.delete(x.k));
        }
      }
    }));
    return Promise.all(texts.map((t, i) => known.get(keys[i]) ?? inflight.get(keys[i]) ?? t));
  }

  /* ---------- auth: signed cookie, no server-side sessions ---------- */
  const SESSION = crypto.createHmac('sha256', `reader:${APP_PASSWORD}`).update('session-v1').digest('hex');
  const COOKIE = 'reader_session';
  const failures = new Map(); // ip -> { n, until }
  function isAuthed(req) {
    if (!APP_PASSWORD) return true;
    const got = (req.cookie || '').match(new RegExp(`(?:^|;\\s*)${COOKIE}=([a-f0-9]{64})`))?.[1];
    return !!got && crypto.timingSafeEqual(Buffer.from(got), Buffer.from(SESSION));
  }
  const sessionCookie = (req, value, maxAge) =>
    `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${req.secure ? '; Secure' : ''}`;

  /* ---------- routes ---------- */
  const json = (req) => { try { return JSON.parse(req.body || '{}'); } catch { throw httpError(400, 'Invalid JSON'); } };

  const routes = {
    'POST /api/login': async (req) => {
      const f = failures.get(req.ip);
      if (f && f.n >= 5 && Date.now() < f.until) throw httpError(429, 'Too many attempts — try again in a few minutes');
      const { password = '' } = json(req);
      const a = crypto.createHash('sha256').update(String(password)).digest();
      const b = crypto.createHash('sha256').update(APP_PASSWORD).digest();
      if (!APP_PASSWORD || !crypto.timingSafeEqual(a, b)) {
        failures.set(req.ip, { n: (f && Date.now() < f.until ? f.n : 0) + 1, until: Date.now() + 15 * 60e3 });
        throw httpError(401, 'Wrong password');
      }
      failures.delete(req.ip);
      return { body: { ok: true }, cookies: [sessionCookie(req, SESSION, 365 * 86400)] };
    },

    'POST /api/logout': async (req) => ({ body: { ok: true }, cookies: [sessionCookie(req, '', 0)] }),

    'GET /api/config': async () => ({
      ...(await getConfig()),
      translation: { enabled: !!OPENAI_KEY, model: MODEL, native: NATIVE },
      auth: !!APP_PASSWORD,
      storage: storage.kind,
    }),

    'PUT /api/config': async (req) => {
      const next = json(req);
      if (!Array.isArray(next.categories)) throw httpError(400, 'Invalid config');
      const cfg = {
        categories: next.categories.map((c) => ({
          id: String(c.id || slug(c.name)), name: String(c.name),
          feeds: (c.feeds || []).map((f) => ({ id: String(f.id || sha(f.url).slice(0, 10)), title: String(f.title || f.url), url: String(f.url), translate: !!f.translate })),
        })),
      };
      await storage.saveConfig(cfg);
      return cfg;
    },

    'GET /api/category': async (req) => {
      const config = await getConfig();
      const cat = config.categories.find((c) => c.id === req.query.get('id'));
      if (!cat) throw httpError(404, 'Unknown category');
      const refresh = req.query.has('refresh');
      const since = Date.now() - KEEP_MS;
      const errors = [];
      const lists = await Promise.all(cat.feeds.map(async (f) => {
        try {
          return (await getFeed(f, refresh)).items.filter((it) => it.date >= since && it.date <= Date.now() + 3600e3);
        } catch (e) {
          errors.push({ feedId: f.id, title: f.title, error: e.message });
          return [];
        }
      }));
      const items = lists.flat().sort((a, b) => b.date - a.date).slice(0, 400);

      // Attach translations we already have (no API calls here).
      const translateFeeds = new Set(cat.feeds.filter((f) => f.translate).map((f) => f.id));
      const want = items.filter((it) => translateFeeds.has(it.feedId));
      const known = await lookupTranslations([...new Set(want.flatMap((it) => [keyOf(it.title), keyOf(it.summary)]))]);
      const out = items.map((it) => {
        if (!translateFeeds.has(it.feedId)) return it;
        const t = known.get(keyOf(it.title)), s = known.get(keyOf(it.summary));
        return t !== undefined && s !== undefined ? { ...it, tr: { title: t, summary: s } } : it;
      });
      return { items: out, errors };
    },

    'GET /api/probe': async (req) => {
      const data = parseFeed(await fetchText(req.query.get('url')), { id: 'probe' });
      if (!data.items.length && !data.title) throw httpError(422, 'No feed found at that URL');
      return { title: data.title, language: data.language, count: data.items.length };
    },

    'POST /api/translate': async (req) => {
      if (!OPENAI_KEY) throw httpError(503, 'No OpenAI API key configured');
      const { texts, html } = json(req);
      if (!Array.isArray(texts) || texts.length > 400) throw httpError(400, 'Bad request');
      return { texts: await translateAll(texts.map((t) => String(t).slice(0, 8000)), !!html) };
    },

    // Read/seen ids, synced across devices.
    'GET /api/state': async () => storage.getState(),
    'POST /api/state': async (req) => {
      const { seen = [], read = [] } = json(req);
      const clean = (a) => (Array.isArray(a) ? a : []).map(String).filter((id) => /^[a-f0-9]{16}$/.test(id)).slice(0, 2000);
      await storage.addState({ seen: clean(seen), read: clean(read) });
      return { ok: true };
    },

    // 👍 / 👎 per article, kept forever (with a snapshot of the article for later use).
    'GET /api/reactions': async (req) => ({ reactions: await storage.getReactions(req.query.has('full')) }),
    'POST /api/reactions': async (req) => {
      const { id, value = null, article } = json(req);
      if (!/^[a-f0-9]{16}$/.test(String(id))) throw httpError(400, 'Bad article id');
      if (value !== null && value !== 'up' && value !== 'down') throw httpError(400, 'value must be "up", "down" or null');
      const str = (v, n) => (typeof v === 'string' ? v.slice(0, n) : undefined);
      const url = (v) => (typeof v === 'string' && /^https?:\/\//.test(v) ? v.slice(0, 2000) : undefined);
      const snapshot = value && article && {
        title: str(article.title, 500), link: url(article.link), image: url(article.image),
        feedId: str(article.feedId, 40), feed: str(article.feed, 200), category: str(article.category, 200),
        date: Number.isFinite(article.date) ? article.date : undefined,
      };
      await storage.setReaction(String(id), value, snapshot);
      return { ok: true, id, value };
    },

    // Parses an uploaded OPML (never stored) and files each new feed into one of the existing
    // categories using the LLM. Without a key / categories, the OPML's own folders are kept.
    'POST /api/import-opml': async (req) => {
      const config = await getConfig();
      let imported;
      try { imported = parseOpml(req.body); } catch { imported = []; }
      const knownUrls = new Set(config.categories.flatMap((c) => c.feeds.map((f) => f.url)));
      const fresh = [];
      for (const c of imported) for (const f of c.feeds) {
        if (knownUrls.has(f.url)) continue;
        knownUrls.add(f.url);
        fresh.push({ ...f, folder: c.name });
      }
      const total = imported.reduce((n, c) => n + c.feeds.length, 0);
      if (!total) throw httpError(422, 'No feeds found in that file');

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
          `Also set "translate": true only if the feed is mainly published in a language other than ${NATIVE_NAMES.join(' or ')} ` +
          `(the reader reads ${NATIVE_NAMES.length > 1 ? 'these' : 'it'} natively; feeds in any other language need translation). ` +
          'Respond with JSON only: {"assign":[{"i":<index>,"category":"<existing name>","translate":<bool>}]} with one entry per feed.';
        for (let start = 0; start < fresh.length; start += 50) {
          const batch = fresh.slice(start, start + 50);
          const out = await chatJSON(system, { categories: cats, feeds: batch.map((f, i) => ({ i, title: f.title, url: f.url, folder: f.folder })) });
          const byIndex = new Map((out.assign || []).map((a) => [Number(a.i), a]));
          // A feed's declared <language> beats the model's guess for the translate flag.
          const langs = await Promise.all(batch.map((f) => getFeed(f).then((d) => d.language.toLowerCase(), () => '')));
          batch.forEach((f, i) => {
            const a = byIndex.get(i);
            const valid = a && config.categories.some((c) => c.name === a.category);
            const lang = langs[i];
            const translate = f.explicitTranslate ? f.translate : lang ? !isNative(lang) : a ? !!a.translate : f.translate;
            place(f, valid ? a.category : config.categories[0].name, translate);
          });
        }
      } else {
        for (const f of fresh) place(f, f.folder, f.translate);
      }

      await storage.saveConfig(config);
      return { categories: config.categories, summary: { added, skipped: total - fresh.length } };
    },

    'GET /api/opml': async () => ({
      raw: true,
      headers: {
        'Content-Type': 'text/x-opml; charset=utf-8',
        'Content-Disposition': `attachment; filename="reader-subscriptions-${new Date().toISOString().slice(0, 10)}.opml"`,
      },
      body: toOpml(await getConfig()),
    }),
  };

  async function serveStatic(pathname) {
    const root = path.resolve(publicDir);
    let file = path.normalize(path.join(root, decodeURIComponent(pathname)));
    if (!file.startsWith(root)) return { status: 403, headers: { 'Content-Type': 'text/plain' }, body: 'Forbidden' };
    try {
      if ((await fs.stat(file)).isDirectory()) file = path.join(file, 'index.html');
    } catch {
      file = path.join(root, 'index.html'); // SPA fallback
    }
    try {
      return { status: 200, headers: { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' }, body: await fs.readFile(file) };
    } catch {
      return { status: 404, headers: { 'Content-Type': 'text/plain' }, body: 'Not found' };
    }
  }

  const jsonResponse = (status, data, cookies) => ({
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' },
    body: JSON.stringify(data),
    ...(cookies && { cookies }),
  });

  async function handle(req) {
    const route = routes[`${req.method} ${req.path}`];
    if (!route) return req.method === 'GET' ? serveStatic(req.path) : jsonResponse(404, { error: 'Not found' });
    if (req.path !== '/api/login' && !isAuthed(req)) return jsonResponse(401, { error: 'auth' });
    try {
      const out = await route(req);
      if (out?.raw) return { status: 200, headers: out.headers, body: out.body };
      if (out?.cookies) return jsonResponse(200, out.body, out.cookies);
      return jsonResponse(200, out);
    } catch (e) {
      if (!e.status) console.error(`[${req.method} ${req.path}]`, e.message);
      return jsonResponse(e.status || 500, { error: e.message });
    }
  }

  return { handle, info: { model: MODEL, translation: !!OPENAI_KEY, auth: !!APP_PASSWORD, storage: storage.kind } };
}
