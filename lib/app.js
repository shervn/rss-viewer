// Readr core: feeds, translation, sources, auth, static files.
// Platform-neutral: takes a plain request object and returns a plain response object, so the
// same code runs behind node:http (server.js) and AWS Lambda (lambda.js).
//
//   request  = { method, path, query: URLSearchParams, headers, cookie, body, ip, secure }
//   response = { status, headers, body, cookies? }
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { XMLParser } from 'fast-xml-parser';

const KEEP_MS = 24 * 3600e3; // articles (and everything about them) are kept for 24h
const FEED_TTL = 10 * 60e3;  // in-memory feed cache
const FEED_WAIT = 4000;      // longest a request waits for sources before answering with what it has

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

// Returns every feed in the file as a flat list (folders are ignored; sections are sorted by AI).
function parseOpml(xmlText) {
  const p = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '', isArray: (n) => n === 'outline' });
  const body = p.parse(xmlText)?.opml?.body;
  const feeds = [];
  const walk = (outlines) => {
    for (const o of outlines || []) {
      if (!o.xmlUrl) { walk(o.outline); continue; }
      if (feeds.some((f) => f.url === o.xmlUrl)) continue;
      const title = decodeEntities(o.title || o.text || o.xmlUrl).replace(/[\u202a-\u202e]/g, '');
      // Exports from this app carry translate="true|false"; otherwise the importer decides from the feed's language.
      const translate = o.translate != null && String(o.translate) === 'true';
      feeds.push({ id: sha(o.xmlUrl).slice(0, 10), title, url: o.xmlUrl, translate, explicitTranslate: o.translate != null });
    }
  };
  walk(body?.outline);
  return feeds;
}

function toOpml(cfg) {
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
  const feeds = cfg.feeds.map((f) => `    <outline type="rss" text="${esc(f.title)}" title="${esc(f.title)}" xmlUrl="${esc(f.url)}" translate="${!!f.translate}" />`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<opml version="1.0">\n  <head><title>Readr subscriptions</title></head>\n  <body>\n${feeds}\n  </body>\n</opml>\n`;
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
      // WordPress feeds end summaries with "The post <title> appeared first on <site>." Drop that.
      summary: truncate(stripHtml(summaryHtml || contentHtml).replace(/\s*The post .{0,300}? appeared first on .{0,120}?\.?\s*$/s, ''), 300),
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
    signal: AbortSignal.timeout(10000),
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

/* ------------------------------ AI pricing ------------------------------ */
// USD per 1M tokens: [input, cached input, output]. Only used for the cost estimate in Settings when
// no OPENAI_ADMIN_KEY is set (with one, the real billed amount is shown). Override with OPENAI_PRICE.
const PRICES = {
  'gpt-5.4-nano': [0.20, 0.02, 1.25],
  'gpt-5-nano': [0.05, 0.005, 0.40],
  'gpt-4.1-nano': [0.10, 0.025, 0.40],
};
const AI_BATCH = 20;      // articles per sort/translate call (small, so a slow or failed call loses little)
const AI_PARALLEL = 4;
const AI_BUDGET = 14e3;   // stop starting AI batches after this long, so responses beat API Gateway's 30 s
const AI_HARD_STOP = 24e3;
const ALL = 'other';      // the single page when there are no sections (or no AI); never an AI choice

/* ================================ app ================================ */
export async function createApp({ storage, publicDir, env = process.env }) {
  const OPENAI_KEY = env.OPENAI_API_KEY || '';
  const OPENAI_ADMIN_KEY = env.OPENAI_ADMIN_KEY || '';
  const APP_PASSWORD = env.APP_PASSWORD || '';
  // Visitors without the password may read (sections, headlines, articles) but change nothing and spend nothing.
  const PUBLIC_READ = /^(1|true|yes)$/i.test(env.PUBLIC_READ || '');
  // Languages the reader reads natively (ISO codes, e.g. "en,fa"): feeds in these aren't auto-marked for translation.
  const NATIVE = (env.NATIVE_LANGUAGES || 'en').split(',').map((c) => c.trim().toLowerCase()).filter(Boolean);
  const isNative = (lang) => NATIVE.some((c) => lang === c || lang.startsWith(c + '-'));
  let MODEL = env.OPENAI_MODEL || '';
  let FALLBACK_MODEL = 'gpt-4.1-nano';
  const PRICE_OVERRIDE = (env.OPENAI_PRICE || '').split(',').map(Number);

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
      console.warn(`[openai] couldn't list models (${e.message}); using ${FALLBACK_MODEL}`);
      MODEL = FALLBACK_MODEL;
    }
  }

  /* ---------- config: { sections: [{id, name, description}], feeds: [{id, title, url, translate}] } ---------- */
  async function getConfig() {
    const cfg = (await storage.getConfig()) || {};
    if (Array.isArray(cfg.feeds)) return { sections: cfg.sections || [], feeds: cfg.feeds };
    // Older configs had feeds inside categories: flatten the feeds and keep the categories as sections.
    const feeds = [];
    for (const c of cfg.categories || []) for (const f of c.feeds || []) if (!feeds.some((x) => x.url === f.url)) feeds.push(f);
    return { sections: (cfg.categories || []).map((c) => ({ id: c.id, name: c.name, description: '' })), feeds };
  }
  // Changes whenever the sections change, so every article gets sorted again into the new set.
  // Sorted by id first: only reordering the tabs shouldn't cost a re-sort. The prompt is included too,
  // so an improved prompt re-sorts the last 24h once.
  const sectionsVersion = (sections) => (sections.length
    ? sha(sortPrompt([{}], false) + JSON.stringify(sections.map((s) => [s.id, s.name, s.description || '']).sort((x, y) => (x[0] < y[0] ? -1 : 1)))).slice(0, 10)
    : '');

  /* ---------- feeds (in-memory cache; also the source of article bodies) ---------- */
  const feedCache = new Map(); // url -> { time, data }  (survives between warm Lambda invocations)
  const feedInflight = new Map(); // url -> promise, so a slow source isn't fetched twice at once
  async function getFeed(feed, refresh) {
    const hit = feedCache.get(feed.url);
    if (hit && !refresh && Date.now() - hit.time < FEED_TTL) return hit.data;
    if (!feedInflight.has(feed.url)) {
      feedInflight.set(feed.url, fetchText(feed.url)
        .then((xml) => { const data = parseFeed(xml, feed); feedCache.set(feed.url, { time: Date.now(), data }); return data; })
        .finally(() => feedInflight.delete(feed.url)));
    }
    return feedInflight.get(feed.url);
  }

  /* ---------- OpenAI ---------- */
  // Reasoning models are cheapest/fastest at the lowest effort; the accepted value differs by generation.
  // Translation runs at the lowest effort. Sorting asks for "low": at "none" the nano models sort badly.
  const effortFor = new Map();
  const EFFORTS = ['minimal', 'none', null];
  async function chatJSON(system, user, { timeoutMs = 50000, effort: wanted } = {}) {
    const model = MODEL;
    const body = {
      model,
      messages: [{ role: 'system', content: system }, { role: 'user', content: JSON.stringify(user) }],
      response_format: { type: 'json_object' },
    };
    const reasoning = /^(gpt-5|o\d)/.test(model);
    const lowest = effortFor.has(model) ? effortFor.get(model) : reasoning ? 'minimal' : null;
    const effort = reasoning && wanted && !effortFor.has(`${model}:${wanted}`) ? wanted : lowest;
    if (effort) body.reasoning_effort = effort;
    const res = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${OPENAI_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      const err = await res.text();
      if (res.status === 400 && /reasoning/i.test(err) && effort) {
        if (effort === wanted) effortFor.set(`${model}:${wanted}`, false); // not supported: use the lowest instead
        else effortFor.set(model, EFFORTS[EFFORTS.indexOf(effort) + 1] ?? null);
        return chatJSON(system, user, { timeoutMs, effort: wanted });
      }
      if ((res.status === 404 || res.status === 400) && /model/i.test(err) && model !== FALLBACK_MODEL) {
        console.warn(`[openai] ${model} unavailable, switching to ${FALLBACK_MODEL}: ${err.slice(0, 200)}`);
        MODEL = FALLBACK_MODEL;
        return chatJSON(system, user, { timeoutMs, effort: wanted });
      }
      throw new Error(`OpenAI ${res.status}: ${err.slice(0, 300)}`);
    }
    if (effort !== wanted) effortFor.set(model, effort);
    const data = await res.json();
    // Token usage per day and model, for the cost line in Settings.
    const u = data.usage || {};
    const cached = u.prompt_tokens_details?.cached_tokens || 0;
    storage.addUsage(new Date().toISOString().slice(0, 10), data.model || model, {
      input: (u.prompt_tokens || 0) - cached, cached, output: u.completion_tokens || 0,
    }).catch((e) => console.warn('[usage]', e.message));
    return JSON.parse(data.choices[0].message.content);
  }

  /* ---------- article bodies: translation on open (stored 24h, like the articles) ---------- */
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

  const keyOf = (t, html) => sha((html ? 'h:' : 't:') + t);
  const inflight = new Map();
  async function translateAll(texts, html) {
    const keys = texts.map((t) => keyOf(t, html));
    const known = await storage.getTranslations([...new Set(keys)]);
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
          part.forEach((x, j) => known.set(x.k, out[j]));
          await storage.putTranslations(part.map((x, j) => [x.k, out[j]]));
        } finally {
          part.forEach((x) => inflight.delete(x.k));
        }
      }
    }));
    return Promise.all(texts.map((t, i) => known.get(keys[i]) ?? inflight.get(keys[i]) ?? t));
  }

  /* ---------- articles: the last 24h, stored with their section and English headline ---------- */
  // Kept in memory between warm invocations so polling doesn't re-read the whole partition each time.
  let articles = null, articlesTime = 0; // Map id -> record
  async function loadArticles(fresh) {
    if (!articles || fresh || Date.now() - articlesTime > 120e3) {
      articles = new Map((await storage.getArticles()).map((a) => [a.id, a]));
      articlesTime = Date.now();
    }
    const since = Date.now() - KEEP_MS;
    for (const [id, a] of articles) if (a.date < since) articles.delete(id);
    return articles;
  }

  const sortPrompt = (sections, translate) =>
    'You help one person read the news. ' +
    (sections.length
      ? 'Sort each article by its topic into exactly one of the reader\'s sections (given as id, name and optional description). ' +
        'Judge only what the article is about, from its title and summary; the language it is written in and the outlet say nothing about its topic. ' +
        'A section named after a place gets the articles about that place (its politics, society and economy), and only those. ' +
        'Every article must get one of the given section ids, even if none fits well: then pick the closest. '
      : '') +
    (translate ? 'For articles marked "tr": true, also translate the headline into fluent, natural English as "en" (keep names and numbers). ' : '') +
    'Respond with JSON only: {"r":[{"i":<index>' + (sections.length ? ',"s":"<section id>"' : '') + (translate ? ',"en":"<English headline, only if tr>"' : '') + '}]}, one entry per article.';

  // Sorts (and translates the headlines of) articles that need it, within a time budget.
  // Whatever doesn't fit in this request is reported as pending; the client asks again.
  async function processArticles(todo, config, sv, startedAt) {
    // The model's answer must be one of the section ids; accept a section name too, as a slip.
    const sectionId = new Map(config.sections.flatMap((s) => [[s.id, s.id], [s.name.toLowerCase(), s.id]]));
    const trFeeds = new Set(config.feeds.filter((f) => f.translate).map((f) => f.id));
    const batches = [];
    for (let i = 0; i < todo.length; i += AI_BATCH) batches.push(todo.slice(i, i + AI_BATCH));
    const done = [];
    let error = '';
    await Promise.all(Array.from({ length: Math.min(AI_PARALLEL, batches.length) }, async () => {
      while (batches.length && Date.now() - startedAt < AI_BUDGET) {
        const batch = batches.shift();
        const classify = config.sections.length > 0 && batch.some((a) => a.sv !== sv);
        const wantTr = batch.some((a) => trFeeds.has(a.feedId) && a.tr == null);
        try {
          const out = await chatJSON(sortPrompt(classify ? config.sections : [], wantTr), {
            ...(classify && { sections: config.sections.map((s) => ({ id: s.id, name: s.name, description: s.description || undefined })) }),
            articles: batch.map((a, i) => ({
              i, title: a.title, summary: truncate(a.summary || '', 160) || undefined,
              ...(wantTr && trFeeds.has(a.feedId) && a.tr == null && { tr: true }),
            })),
          }, { timeoutMs: Math.max(4000, AI_HARD_STOP - (Date.now() - startedAt)), effort: classify ? 'low' : undefined });
          const byIndex = new Map((Array.isArray(out.r) ? out.r : []).map((r) => [Number(r.i), r]));
          batch.forEach((a, i) => {
            const r = byIndex.get(i);
            if (!r) return; // left out by the model: stays pending, retried next time
            const id = classify && (sectionId.get(String(r.s ?? '')) || sectionId.get(String(r.s ?? '').toLowerCase()));
            if (id) { a.section = id; a.sv = sv; } // an unknown id leaves the article unsorted: retried next time
            if (trFeeds.has(a.feedId) && a.tr == null && typeof r.en === 'string' && r.en.trim()) a.tr = r.en.trim();
            done.push(a);
          });
        } catch (e) {
          console.warn('[sort]', e.message);
          error = e.message;
        }
      }
    }));
    return { done, error };
  }

  // What's stored, as last sorted: no feed fetching, no AI, no writes. Guests only ever get this; the owner's
  // page shows it at once on opening, while a second request fetches and sorts what's new.
  async function getStoredArticles() {
    const config = await getConfig();
    const sv = sectionsVersion(config.sections);
    const feedIds = new Set(config.feeds.map((f) => f.id));
    const items = [...(await loadArticles()).values()]
      .filter((a) => feedIds.has(a.feedId) && (!sv || !OPENAI_KEY || a.sv === sv))
      .sort((a, b) => b.date - a.date).slice(0, 1200)
      .map(({ sv: v, section, ...rest }) => ({ ...rest, section: sv && OPENAI_KEY ? section : ALL }));
    return { items, pending: 0, errors: [] };
  }

  async function getArticles(refresh) {
    const startedAt = Date.now();
    const config = await getConfig();
    const since = Date.now() - KEEP_MS;
    const errors = [];
    const store = await loadArticles(refresh);
    const fresh = [];
    // A slow source mustn't hold up the rest: whatever isn't back by the deadline keeps loading
    // into the feed cache and is picked up by the app's next request (it's told to ask again).
    let late = 0;
    const deadline = new Promise((r) => setTimeout(r, FEED_WAIT, 'late'));
    await Promise.all(config.feeds.map(async (f) => {
      try {
        const feed = await Promise.race([getFeed(f, refresh), deadline]);
        if (feed === 'late') { late++; return; }
        for (const it of feed.items) {
          if (it.date < since || it.date > Date.now() + 3600e3 || store.has(it.id)) continue;
          const rec = { id: it.id, feedId: f.id, title: it.title, link: it.link, date: it.date, author: it.author, summary: it.summary, image: it.image };
          store.set(it.id, rec);
          fresh.push(rec);
        }
      } catch (e) {
        errors.push({ feedId: f.id, title: f.title, error: e.message });
      }
    }));

    const feedIds = new Set(config.feeds.map((f) => f.id));
    const trFeeds = new Set(config.feeds.filter((f) => f.translate).map((f) => f.id));
    const sv = sectionsVersion(config.sections);
    const live = [...store.values()].filter((a) => feedIds.has(a.feedId)).sort((a, b) => b.date - a.date).slice(0, 1200);
    const needsWork = (a) => OPENAI_KEY && ((sv && a.sv !== sv) || (trFeeds.has(a.feedId) && a.tr == null));
    const todo = live.filter(needsWork);
    const { done, error } = todo.length ? await processArticles(todo, config, sv, startedAt) : { done: [] };

    // New articles are stored even before they're sorted; sorted ones are stored again with the result.
    const dirty = new Map([...fresh, ...done].map((a) => [a.id, a]));
    if (dirty.size) await storage.putArticles([...dirty.values()]);

    // Without sections (or AI) everything is on one page. Unsorted articles appear once they're sorted.
    const sectionOf = (a) => (sv && a.sv === sv ? a.section : sv && OPENAI_KEY ? null : ALL);
    return {
      items: live.map((a) => {
        const { sv: _sv, section: _s, ...rest } = a;
        return { ...rest, section: sectionOf(a), ...(needsWork(a) && { pending: true }) };
      }),
      pending: live.filter(needsWork).length,
      ...(error && { sortError: error }),
      ...(late && { late }),
      errors,
    };
  }

  // The full article body comes from the feed itself (bodies aren't stored, only the last 24h of headlines).
  async function getArticleBody(id) {
    const store = await loadArticles();
    let rec = store.get(id) || (await storage.getArticle(id));
    if (!rec) return null;
    const config = await getConfig();
    const feed = config.feeds.find((f) => f.id === rec.feedId);
    let content = '';
    if (feed) {
      try { content = (await getFeed(feed)).items.find((it) => it.id === id)?.content || ''; } catch {}
    }
    return { rec, feed, config, content: content || rec.summary || '' };
  }

  /* ---------- OpenAI cost, last 30 days ---------- */
  async function getUsage() {
    const days = 30;
    const since = new Date(Date.now() - days * 86400e3).toISOString().slice(0, 10);
    const rows = (await storage.getUsage()).filter((r) => r.day >= since);
    const byModel = {};
    for (const r of rows) {
      const m = (byModel[r.model] ||= { input: 0, cached: 0, output: 0 });
      m.input += r.input || 0; m.cached += r.cached || 0; m.output += r.output || 0;
    }
    let estimate = 0;
    const unpriced = [];
    for (const [model, t] of Object.entries(byModel)) {
      const base = model.replace(/-\d{4}-\d{2}-\d{2}$/, '');
      const p = PRICE_OVERRIDE.length === 3 && PRICE_OVERRIDE.every(Number.isFinite) ? PRICE_OVERRIDE : PRICES[base];
      if (!p) { unpriced.push(model); continue; }
      estimate += (t.input * p[0] + t.cached * p[1] + t.output * p[2]) / 1e6;
    }
    const tokens = Object.values(byModel).reduce((n, t) => n + t.input + t.cached + t.output, 0);
    const out = { days, tokens, estimate, unpriced, billed: null };
    if (OPENAI_ADMIN_KEY) {
      // Real billed amount for the whole organization, from OpenAI's Costs API (needs an admin key).
      try {
        const start = Math.floor(Date.now() / 1000) - days * 86400;
        let total = 0, page = '';
        for (let n = 0; n < 5; n++) {
          const res = await fetch(`https://api.openai.com/v1/organization/costs?start_time=${start}&bucket_width=1d&limit=31${page ? `&page=${encodeURIComponent(page)}` : ''}`, {
            headers: { Authorization: `Bearer ${OPENAI_ADMIN_KEY}` }, signal: AbortSignal.timeout(10000),
          });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const data = await res.json();
          for (const b of data.data || []) for (const r of b.results || []) total += Number(r.amount?.value) || 0;
          if (!data.has_more || !data.next_page) break;
          page = data.next_page;
        }
        out.billed = total;
      } catch (e) {
        out.billedError = e.message;
      }
    }
    return out;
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
  const feedLanguage = (f) => getFeed(f).then((d) => d.language.toLowerCase(), () => '');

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

    'GET /api/config': async (req) => ({
      ...(await getConfig()),
      translation: { enabled: !!OPENAI_KEY, model: MODEL, native: NATIVE },
      auth: !!APP_PASSWORD,
      guest: !!req.guest,
      storage: storage.kind,
    }),

    'PUT /api/config': async (req) => {
      const next = json(req);
      if (!Array.isArray(next.sections) || !Array.isArray(next.feeds)) throw httpError(400, 'Invalid config');
      const ids = new Set();
      const cfg = {
        sections: next.sections.filter((s) => String(s.name || '').trim()).map((s) => {
          let id = String(s.id || '') || `${slug(s.name)}-${Date.now().toString(36)}`;
          if (id === ALL || ids.has(id)) id = `${slug(s.name)}-${sha(id + Math.random()).slice(0, 6)}`;
          ids.add(id);
          return { id, name: String(s.name).trim().slice(0, 60), description: String(s.description || '').trim().slice(0, 300) };
        }),
        feeds: next.feeds.map((f) => ({ id: String(f.id || sha(f.url).slice(0, 10)), title: String(f.title || f.url), url: String(f.url), translate: !!f.translate })),
      };
      await storage.saveConfig(cfg);
      return cfg;
    },

    // Every article of the last 24h, each with its section. Bodies are left out (see /api/article),
    // which keeps this response small.
    // Plain = stored only (instant). ?sort fetches the feeds (10-min cache) and sorts what's new; ?refresh skips the cache.
    'GET /api/articles': async (req) => (req.guest || !(req.query.has('refresh') || req.query.has('sort'))
      ? getStoredArticles()
      : getArticles(req.query.has('refresh'))),

    'GET /api/article': async (req) => {
      const found = await getArticleBody(String(req.query.get('id')));
      if (!found) throw httpError(404, 'This article is older than 24 hours');
      return { id: found.rec.id, content: found.content };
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

    'GET /api/usage': async () => getUsage(),

    // Read/seen ids, synced across devices.
    'GET /api/state': async () => storage.getState(),
    'POST /api/state': async (req) => {
      const { seen = [], read = [] } = json(req);
      const clean = (a) => (Array.isArray(a) ? a : []).map(String).filter((id) => /^[a-f0-9]{16}$/.test(id)).slice(0, 2000);
      await storage.addState({ seen: clean(seen), read: clean(read) });
      return { ok: true };
    },

    // 👍 / 👎 per article, kept forever in their own store, with a full copy of the article
    // (including its body), since the article itself disappears after 24h.
    'GET /api/reactions': async (req) => ({ reactions: await storage.getReactions(req.query.has('full')) }),
    'POST /api/reactions': async (req) => {
      const { id, value = null, article } = json(req);
      if (!/^[a-f0-9]{16}$/.test(String(id))) throw httpError(400, 'Bad article id');
      if (value !== null && value !== 'up' && value !== 'down') throw httpError(400, 'value must be "up", "down" or null');
      let snapshot;
      if (value) {
        const found = await getArticleBody(String(id));
        if (found) {
          const { rec, feed, config, content } = found;
          const section = config.sections.find((s) => s.id === rec.section && rec.sv === sectionsVersion(config.sections));
          snapshot = {
            title: rec.title, titleEn: rec.tr, link: rec.link, image: rec.image, date: rec.date, author: rec.author,
            summary: rec.summary, content: content.slice(0, 80000), feedId: rec.feedId, feed: feed?.title, section: section?.name,
          };
        } else if (article) { // already expired on the server: keep what the client sent
          const str = (v, n) => (typeof v === 'string' ? v.slice(0, n) : undefined);
          const url = (v) => (typeof v === 'string' && /^https?:\/\//.test(v) ? v.slice(0, 2000) : undefined);
          snapshot = {
            title: str(article.title, 500), link: url(article.link), image: url(article.image),
            feedId: str(article.feedId, 40), feed: str(article.feed, 200), section: str(article.section, 200),
            date: Number.isFinite(article.date) ? article.date : undefined,
          };
        }
      }
      await storage.setReaction(String(id), value, snapshot);
      return { ok: true, id, value };
    },

    // Adds the feeds of an uploaded OPML (the file isn't kept). Folders are ignored: the AI sorts
    // articles into your sections. A feed's declared language decides whether it gets translated.
    'POST /api/import-opml': async (req) => {
      const config = await getConfig();
      let imported;
      try { imported = parseOpml(req.body); } catch { imported = []; }
      if (!imported.length) throw httpError(422, 'No feeds found in that file');
      const known = new Set(config.feeds.map((f) => f.url));
      const fresh = imported.filter((f) => !known.has(f.url));
      const langs = await Promise.all(fresh.map((f) => (f.explicitTranslate ? '' : feedLanguage(f))));
      fresh.forEach((f, i) => {
        const translate = f.explicitTranslate ? f.translate : langs[i] ? !isNative(langs[i]) : false;
        config.feeds.push({ id: f.id, title: f.title, url: f.url, translate });
      });
      await storage.saveConfig(config);
      return { ...config, summary: { added: fresh.length, skipped: imported.length - fresh.length } };
    },

    'GET /api/opml': async () => ({
      raw: true,
      headers: {
        'Content-Type': 'text/x-opml; charset=utf-8',
        'Content-Disposition': `attachment; filename="readr-subscriptions-${new Date().toISOString().slice(0, 10)}.opml"`,
      },
      body: toOpml(await getConfig()),
    }),
  };

  // The only API routes open to guests (with PUBLIC_READ). All read-only.
  const GUEST_ROUTES = new Set(['GET /api/config', 'GET /api/articles', 'GET /api/article']);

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
    if (req.path !== '/api/login' && !isAuthed(req)) {
      if (!PUBLIC_READ || !GUEST_ROUTES.has(`${req.method} ${req.path}`)) return jsonResponse(401, { error: 'auth' });
      req.guest = true;
    }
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

  return { handle, info: { model: MODEL, translation: !!OPENAI_KEY, auth: !!APP_PASSWORD, publicRead: PUBLIC_READ && !!APP_PASSWORD, storage: storage.kind } };
}
