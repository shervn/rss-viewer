// HouRSS core: feeds, embeddings and per-user sections, translation, sources, accounts, static files.
// Platform-neutral: takes a plain request object and returns a plain response object, so the
// same code runs behind node:http (server.js) and AWS Lambda (lambda.js).
//
//   request  = { method, path, query: URLSearchParams, headers, cookie, body, ip, secure }
//   response = { status, headers, body, cookies? }
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';
import { AsyncLocalStorage } from 'node:async_hooks';
import { XMLParser } from 'fast-xml-parser';
import { createAuth } from './auth.js';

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
      // Exports from this app carry to="<language>" (older ones translate="true|false"); otherwise the importer
      // decides from the feed's language.
      const to = o.to != null ? langOk(String(o.to)) : o.translate != null ? (String(o.translate) === 'true' ? 'en' : '') : null;
      feeds.push({ id: sha(o.xmlUrl).slice(0, 10), title, url: o.xmlUrl, to: to ?? '', explicitTo: to != null });
    }
  };
  walk(body?.outline);
  return feeds;
}

function toOpml(cfg) {
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
  const feeds = cfg.feeds.map((f) => `    <outline type="rss" text="${esc(f.title)}" title="${esc(f.title)}" xmlUrl="${esc(f.url)}" to="${feedTo(f)}" />`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<opml version="1.0">\n  <head><title>HouRSS subscriptions</title></head>\n  <body>\n${feeds}\n  </body>\n</opml>\n`;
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

// Any signed-in user can make the server fetch a URL, so only public http(s) hosts are allowed:
// no localhost, private networks, link-local (cloud metadata) or other special addresses.
const PRIVATE = [
  /^0\./, /^10\./, /^127\./, /^169\.254\./, /^172\.(1[6-9]|2\d|3[01])\./, /^192\.168\./, /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./,
  /^(22[4-9]|2[3-5]\d)\./, /^::1?$/, /^f[cd]/i, /^fe[89ab]/i, /^::ffff:/i,
];
const hostOk = new Map(); // hostname -> expiry, so a feed's host is resolved at most every 10 minutes
async function assertPublicUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { throw httpError(400, 'Not a valid link'); }
  if (!/^https?:$/.test(u.protocol)) throw httpError(400, 'Only http and https links are supported');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (/^localhost$|\.localhost$|\.internal$|\.local$/i.test(host)) throw httpError(400, 'That address is not allowed');
  if ((hostOk.get(host) || 0) > Date.now()) return u;
  const addrs = net.isIP(host) ? [host] : (await dns.lookup(host, { all: true }).catch(() => { throw new Error('Host not found'); })).map((a) => a.address);
  if (!addrs.length || addrs.some((a) => PRIVATE.some((r) => r.test(a)))) throw httpError(400, 'That address is not allowed');
  hostOk.set(host, Date.now() + 10 * 60e3);
  return u;
}

async function fetchText(url) {
  let res;
  for (let hops = 0; ; hops++) { // redirects followed by hand, so each hop is checked too
    await assertPublicUrl(url);
    res = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125 Mobile Safari/537.36 RSSReader',
        Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.8',
      },
      redirect: 'manual',
      signal: AbortSignal.timeout(10000),
    });
    const loc = res.status >= 300 && res.status < 400 && res.headers.get('location');
    if (!loc) break;
    if (hops >= 5) throw new Error('Too many redirects');
    url = new URL(loc, url).href;
  }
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
  'text-embedding-3-small': [0.02, 0.02, 0],
  'text-embedding-3-large': [0.13, 0.13, 0],
  'gpt-5.4-nano': [0.20, 0.02, 1.25],
  'gpt-5-nano': [0.05, 0.005, 0.40],
  'gpt-4.1-nano': [0.10, 0.025, 0.40],
};
const AI_BATCH = 20;      // headlines per translate call (small, so a slow or failed call loses little)
const EMBED_BATCH = 200;  // articles per embeddings call
const EMBED_DIMS = 256;   // short vectors: plenty to tell sections apart, and small to store (256 bytes each)
const MAX_FEEDS = 300, MAX_SECTIONS = 30;
const PAGE = 40;          // articles per section per page; the app loads the next page as you scroll
const AI_PARALLEL = 4;
const AI_BUDGET = 14e3;   // stop starting AI batches after this long, so responses beat API Gateway's 30 s
const AI_HARD_STOP = 24e3;
// Languages a source can be read in (the target of machine translation). '' = the source's own language.
const LANGS = {
  en: 'English', de: 'German', fa: 'Persian', fr: 'French', es: 'Spanish', it: 'Italian', pt: 'Portuguese', nl: 'Dutch',
  pl: 'Polish', tr: 'Turkish', ar: 'Arabic', ru: 'Russian', uk: 'Ukrainian', zh: 'Chinese (Simplified)', ja: 'Japanese', ko: 'Korean', hi: 'Hindi',
};
const langOk = (l) => (Object.hasOwn(LANGS, l) ? l : '');
// A feed's target language; configs from before per-source languages had translate: true (= English).
const feedTo = (f) => langOk(f.to ?? (f.translate ? 'en' : ''));
// Translated headlines are stored per language on the shared article: { en: '…', de: '…' } (older: a string = English).
const trOf = (a, lang) => (typeof a.tr === 'string' ? (lang === 'en' ? a.tr : undefined) : a.tr?.[lang]);
const setTr = (a, lang, text) => { a.tr = { ...(typeof a.tr === 'string' ? { en: a.tr } : a.tr), [lang]: text }; };
const ALL = 'other';      // the single page when there are no sections (or no AI); never an AI choice

/* ------------------------------ vectors ------------------------------ */
// Embeddings are stored as int8 (scaled by the vector's largest component) in base64. Similarity is the
// cosine, which ignores the scale, so it needn't be stored.
const normalize = (v) => {
  let n = 0; for (const x of v) n += x * x;
  n = Math.sqrt(n) || 1;
  return Float32Array.from(v, (x) => x / n);
};
const packVec = (v) => {
  let max = 0; for (const x of v) max = Math.max(max, Math.abs(x));
  return Buffer.from(Int8Array.from(v, (x) => Math.round((x / (max || 1)) * 127)).buffer).toString('base64');
};
const unpackVec = (s) => { const b = Buffer.from(s, 'base64'); return normalize(new Int8Array(b.buffer, b.byteOffset, b.length)); };
const dot = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };

/* ================================ app ================================ */
export async function createApp({ storage, publicDir, env = process.env }) {
  const OPENAI_KEY = env.OPENAI_API_KEY || '';
  const OPENAI_ADMIN_KEY = env.OPENAI_ADMIN_KEY || '';
  const EMBED_MODEL = env.OPENAI_EMBED_MODEL || 'text-embedding-3-small';
  const auth = createAuth(env);
  // The user a request belongs to, so every OpenAI call it makes is counted towards them (admin view).
  const requestUser = new AsyncLocalStorage();
  const addUsage = (model, tokens) => storage.addUsage(new Date().toISOString().slice(0, 10), model, tokens, requestUser.getStore())
    .catch((e) => console.warn('[usage]', e.message));
  // Languages the reader reads natively (ISO codes, e.g. "en,fa"): feeds in these aren't auto-marked for translation;
  // others are translated into the first one by default.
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

  /* ---------- per-user config: { sections: [{id, name, description, emb?, embKey?}], feeds: [{id, title, url, to}] } ---------- */
  // A feed's id is derived from its URL, so two people with the same source share its articles (and their
  // embeddings and translated headlines): each article is processed once, whoever reads it.
  async function getConfig(uid) {
    const cfg = (await storage.getConfig(uid)) || {};
    return { sections: cfg.sections || [], feeds: (cfg.feeds || []).map(({ translate, ...f }) => ({ ...f, to: feedTo({ translate, ...f }) })) };
  }
  const publicConfig = (cfg) => ({ ...cfg, sections: cfg.sections.map(({ emb, embKey, ...s }) => s) });

  /* ---------- sections by embedding: an article goes to the section whose description it is closest to ---------- */
  // Each section is embedded once (when it's created or its name/description changes); each article once, for
  // everybody. Sorting someone's articles is then just arithmetic: no AI call per user, and a new user or new
  // sections never re-process the stored articles.
  // A bare name ("Tech") is a weak target for headlines, so each section is represented by the centroid of its
  // description plus a dozen example headlines the chat model writes for it, once, when the section changes.
  const sectionText = (s) => `News about ${s.name}${s.description ? `: ${s.description}` : ''}`;
  const embKeyOf = (s) => sha(`v2:${EMBED_MODEL}:${EMBED_DIMS}:${sectionText(s)}`).slice(0, 12);
  const EXAMPLES_PROMPT =
    'You help set up sections of a news reader. For each section (name and optional description), write 12 realistic, ' +
    'varied English news headlines that clearly belong in it and in no other typical news section. Cover its different sub-topics. ' +
    'Respond with JSON only: {"r":[{"i":<index>,"h":["headline", ...]}]}.';
  async function sectionExamples(todo) {
    try {
      const out = await chatJSON(EXAMPLES_PROMPT, { sections: todo.map((s, i) => ({ i, name: s.name, description: s.description || undefined })) }, { timeoutMs: 15000 });
      const byIndex = new Map((Array.isArray(out.r) ? out.r : []).map((r) => [Number(r.i), r.h]));
      return todo.map((_, i) => (Array.isArray(byIndex.get(i)) ? byIndex.get(i).map(String).filter(Boolean).slice(0, 16) : []));
    } catch (e) {
      console.warn('[sections] examples:', e.message); // fall back to the description alone
      return todo.map(() => []);
    }
  }
  // Embeds sections that have no (current) embedding. Returns true if any changed, so the caller saves.
  async function embedSections(sections) {
    const todo = sections.filter((s) => s.embKey !== embKeyOf(s) || !s.emb);
    if (!todo.length || !OPENAI_KEY) return false;
    const examples = await sectionExamples(todo);
    const texts = todo.flatMap((s, i) => [sectionText(s), ...examples[i]]);
    const vecs = await embed(texts);
    let k = 0;
    todo.forEach((s, i) => {
      const group = vecs.slice(k, k += 1 + examples[i].length);
      const mean = new Float32Array(EMBED_DIMS);
      group.forEach((v, j) => { const w = j === 0 ? 2 : 1; for (let d = 0; d < EMBED_DIMS; d++) mean[d] += w * v[d]; }); // the description counts double
      s.emb = packVec(normalize(mean));
      s.embKey = embKeyOf(s);
    });
    return true;
  }
  const vecCache = new Map(); // packed string -> unpacked vector (article ids come and go with the 24h window)
  const vecOf = (packed) => {
    let v = vecCache.get(packed);
    if (!v) { if (vecCache.size > 20000) vecCache.clear(); v = unpackVec(packed); vecCache.set(packed, v); }
    return v;
  };
  // Returns article -> section id (null if the article has no embedding yet).
  function sectionAssigner(sections) {
    const secs = sections.filter((s) => s.emb && s.embKey === embKeyOf(s)).map((s) => ({ id: s.id, v: vecOf(s.emb) }));
    if (!secs.length || secs.length !== sections.length) return () => null;
    return (a) => {
      if (!a.emb) return null;
      const v = vecOf(a.emb);
      let best = secs[0].id, bestScore = -Infinity;
      for (const s of secs) { const d = dot(v, s.v); if (d > bestScore) { bestScore = d; best = s.id; } }
      return best;
    };
  }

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
    addUsage(data.model || model, { input: (u.prompt_tokens || 0) - cached, cached, output: u.completion_tokens || 0 });
    return JSON.parse(data.choices[0].message.content);
  }

  async function embed(texts, timeoutMs = 20000) {
    const res = await fetch('https://api.openai.com/v1/embeddings', {
      method: 'POST',
      headers: { Authorization: `Bearer ${OPENAI_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: EMBED_MODEL, input: texts.map((t) => t.slice(0, 2000) || ' '), dimensions: EMBED_DIMS }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`OpenAI ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const data = await res.json();
    addUsage(EMBED_MODEL, { input: data.usage?.prompt_tokens || 0 });
    return data.data.sort((a, b) => a.index - b.index).map((d) => normalize(d.embedding));
  }

  /* ---------- article bodies: translation on open (stored 24h, like the articles) ---------- */
  const SYSTEM_PROMPT = (html, to) =>
    `You are a professional news translator. Translate every string in the "texts" array into fluent, natural ${LANGS[to]}. ` +
    `Preserve meaning, names, numbers and tone. If a string is already in ${LANGS[to]}, return it unchanged. ` +
    (html ? 'Strings may contain inline HTML; keep every tag and attribute exactly as-is and translate only the human-readable text. ' : '') +
    'Respond with JSON only: {"texts": [...]} with exactly the same number of items, in the same order.';

  async function translateBatch(texts, html, to) {
    try {
      const out = (await chatJSON(SYSTEM_PROMPT(html, to), { texts })).texts;
      if (!Array.isArray(out) || out.length !== texts.length) throw new Error('Translation length mismatch');
      return out.map(String);
    } catch (e) {
      if (texts.length === 1) throw e;
      const mid = Math.ceil(texts.length / 2); // model miscounted? split and retry
      return [...(await translateBatch(texts.slice(0, mid), html, to)), ...(await translateBatch(texts.slice(mid), html, to))];
    }
  }

  const keyOf = (t, html, to) => sha((to === 'en' ? '' : `${to}:`) + (html ? 'h:' : 't:') + t); // English keys unchanged
  const inflight = new Map();
  async function translateAll(texts, html, to = 'en') {
    const keys = texts.map((t) => keyOf(t, html, to));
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
        const p = translateBatch(part.map((x) => x.t), html, to);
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
  // The whole 24h window is read from DynamoDB only when it changed: every write bumps a version stamp (one small
  // item), and a warm instance checks that stamp at most every 20 s instead of re-reading thousands of articles.
  let articlesVersion = -1, versionChecked = 0;
  async function loadArticles(fresh) {
    if (!articles || fresh) {
      const [list, v] = await Promise.all([storage.getArticles(), storage.getArticlesVersion()]);
      articles = new Map(list.map((a) => [a.id, a]));
      articlesVersion = v; versionChecked = Date.now();
    } else if (Date.now() - versionChecked > 20e3) {
      versionChecked = Date.now();
      const v = await storage.getArticlesVersion();
      if (v !== articlesVersion) return loadArticles(true);
    }
    const since = Date.now() - KEEP_MS;
    for (const [id, a] of articles) if (a.date < since) articles.delete(id);
    return articles;
  }
  // Writes articles and bumps the stamp. This instance already holds what it wrote, so it only re-reads if someone
  // else wrote in between (the stamp moved by more than one).
  async function saveArticles(list) {
    if (!list.length) return;
    await storage.putArticles(list);
    const v = await storage.bumpArticlesVersion();
    if (v === articlesVersion + 1) articlesVersion = v; else versionChecked = 0;
    viewCache.clear();
  }

  const TR_PROMPT = (to) =>
    `You translate news headlines. Translate each article's title into fluent, natural ${LANGS[to]} (keep names and numbers). ` +
    `If a title is already in ${LANGS[to]}, return it unchanged. ` +
    'Respond with JSON only: {"r":[{"i":<index>,"t":"<translated headline>"}]}, one entry per article.';
  const embedText = (a) => `${a.title}\n${a.summary || ''}`.slice(0, 1500);

  // Embeds new articles and translates the headlines this user wants in English, within a time budget.
  // Both results are stored on the shared article, so nobody pays for them twice. Whatever doesn't fit in
  // this request is reported as pending; the client asks again.
  async function processArticles({ toEmbed, toTranslate }, startedAt, { budget = AI_BUDGET, hardStop = AI_HARD_STOP } = {}) {
    const jobs = [];
    for (let i = 0; i < toEmbed.length; i += EMBED_BATCH) jobs.push({ kind: 'emb', batch: toEmbed.slice(i, i + EMBED_BATCH) });
    // toTranslate: [{ a, to }]; one batch per target language.
    const byLang = new Map();
    for (const x of toTranslate) (byLang.get(x.to) || byLang.set(x.to, []).get(x.to)).push(x.a);
    for (const [to, list] of byLang) for (let i = 0; i < list.length; i += AI_BATCH) jobs.push({ kind: 'tr', to, batch: list.slice(i, i + AI_BATCH) });
    const done = new Set();
    let error = '';
    const left = () => Math.max(4000, hardStop - (Date.now() - startedAt));
    await Promise.all(Array.from({ length: Math.min(AI_PARALLEL, jobs.length) }, async () => {
      while (jobs.length && Date.now() - startedAt < budget) {
        const { kind, batch, to } = jobs.shift();
        try {
          if (kind === 'emb') {
            const vecs = await embed(batch.map(embedText), left());
            batch.forEach((a, i) => { a.emb = packVec(vecs[i]); done.add(a); });
          } else {
            const out = await chatJSON(TR_PROMPT(to), { articles: batch.map((a, i) => ({ i, title: a.title })) }, { timeoutMs: left() });
            const byIndex = new Map((Array.isArray(out.r) ? out.r : []).map((r) => [Number(r.i), r]));
            batch.forEach((a, i) => {
              const t = byIndex.get(i)?.t ?? byIndex.get(i)?.en;
              if (typeof t === 'string' && t.trim()) { setTr(a, to, t.trim()); done.add(a); } // left out: retried next time
            });
          }
        } catch (e) {
          console.warn(`[${kind}]`, e.message);
          error = e.message;
        }
      }
    }));
    return { done: [...done], error };
  }

  // Shapes one user's view of the shared articles: their sources only, each article in their nearest section.
  // Without sections (or AI) everything is on one page. Articles without an embedding yet appear once they have one.
  function viewFor(config, list, needsWork = () => false) {
    const feedIds = new Set(config.feeds.map((f) => f.id));
    const sorted = config.sections.length > 0 && !!OPENAI_KEY;
    const assign = sectionAssigner(config.sections);
    const toOf = new Map(config.feeds.map((f) => [f.id, feedTo(f)]));
    const live = list.filter((a) => feedIds.has(a.feedId)).sort(newestFirst);
    return live.map(({ emb, tr, ...rest }) => {
      const to = toOf.get(rest.feedId);
      return {
        ...rest,
        ...(to && trOf({ tr }, to) && { tr: trOf({ tr }, to) }), // the headline in this reader's language for the source
        section: sorted ? assign({ emb }) : ALL,
        ...(needsWork({ emb, tr, ...rest }) && { pending: true }),
      };
    });
  }

  // Newest first; ties broken by id so paging ("older than this one") is exact.
  const newestFirst = (a, b) => b.date - a.date || (a.id < b.id ? 1 : -1);
  const olderThan = (a, date, id) => a.date < date || (a.date === date && a.id < id);
  // A user's full view (every article of their sources, in their section) for the current stamp.
  const viewCache = new Map(); // uid -> { key, items }
  function fullView(uid, config, store, needsWork) {
    const key = `${articlesVersion}:${sha(JSON.stringify(config))}:${articles?.size}`;
    const hit = viewCache.get(uid);
    if (hit && hit.key === key && !needsWork) return hit.items;
    const items = viewFor(config, [...store.values()], needsWork || undefined).filter((a) => a.section);
    if (viewCache.size > 500) viewCache.clear();
    if (!needsWork) viewCache.set(uid, { key, items });
    return items;
  }
  // First page of every section (or, with section + before, the next page of one), plus whether more exist.
  function paginate(items, { section, before, beforeId } = {}) {
    if (section) {
      const older = items.filter((a) => a.section === section && (!before || olderThan(a, before, beforeId)));
      return { items: older.slice(0, PAGE), more: { [section]: older.length > PAGE } };
    }
    const count = new Map(), out = [], more = {};
    for (const a of items) {
      const n = count.get(a.section) || 0;
      if (n < PAGE) out.push(a); else more[a.section] = true;
      count.set(a.section, n + 1);
    }
    return { items: out, more, counts: Object.fromEntries(count) }; // counts: articles per section in the last 24h
  }
  const pageArgs = (q) => ({ section: q.get('section') || undefined, before: Number(q.get('before')) || undefined, beforeId: q.get('beforeId') || '' });

  // What's stored: no feed fetching, no AI, no writes. The page shows it at once on opening; the next page of a
  // section is fetched as you scroll; a second request (sort) processes what's new.
  async function getStoredArticles(uid, q) {
    const config = await getConfig(uid);
    const items = fullView(uid, config, await loadArticles());
    return { ...paginate(items, pageArgs(q)), pending: 0, errors: [] };
  }

  async function getArticles(uid, refresh, q = new URLSearchParams()) {
    const startedAt = Date.now();
    const config = await getConfig(uid);
    const since = Date.now() - KEEP_MS;
    const errors = [];
    const store = await loadArticles(refresh);
    const fresh = [];
    // A slow source mustn't hold up the rest: whatever isn't back by the deadline keeps loading
    // into the feed cache and is picked up by the app's next request (it's told to ask again).
    let late = 0;
    const deadline = new Promise((r) => setTimeout(r, FEED_WAIT, 'late'));
    // The hourly job fetches every followed source; a visit only fetches sources with nothing stored yet (just
    // added), or everything when asked to refresh.
    const covered = new Set([...store.values()].map((a) => a.feedId));
    await Promise.all(config.feeds.filter((f) => refresh || !covered.has(f.id)).map(async (f) => {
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

    // A new or renamed section needs its own embedding first (one small call).
    let sortError = '';
    if (config.sections.length && OPENAI_KEY) {
      try { if (await embedSections(config.sections)) await storage.saveConfig(uid, config); } catch (e) { sortError = e.message; }
    }

    const feedIds = new Set(config.feeds.map((f) => f.id));
    const toOf = new Map(config.feeds.filter((f) => feedTo(f)).map((f) => [f.id, feedTo(f)]));
    const wantsSort = config.sections.length > 0;
    const live = [...store.values()].filter((a) => feedIds.has(a.feedId)).sort(newestFirst);
    const needsEmb = (a) => OPENAI_KEY && wantsSort && !a.emb;
    const needsTr = (a) => OPENAI_KEY && toOf.has(a.feedId) && trOf(a, toOf.get(a.feedId)) == null;
    const needsWork = (a) => needsEmb(a) || needsTr(a);
    const { done, error } = live.some(needsWork) && !sortError
      ? await processArticles({ toEmbed: live.filter(needsEmb), toTranslate: live.filter(needsTr).map((a) => ({ a, to: toOf.get(a.feedId) })) }, startedAt)
      : { done: [] };

    // New articles are stored even before they're processed; processed ones are stored again with the result.
    const dirty = new Map([...fresh, ...done].map((a) => [a.id, a]));
    if (dirty.size) await saveArticles([...dirty.values()]);

    const items = fullView(uid, config, store, live.some(needsWork) ? needsWork : null);
    return {
      ...paginate(items, pageArgs(q)),
      pending: live.filter(needsWork).length,
      ...((error || sortError) && { sortError: sortError || error }),
      ...(late && { late }),
      errors,
    };
  }

  // Hourly, for everybody (a scheduled Lambda, or a timer locally): fetch every source anyone follows, store
  // new articles, embed them, and translate the headlines of sources someone reads in English. When people open
  // the app, their articles are already there and sorted. Returns a small report for the logs.
  async function refreshAll({ budgetMs = 8 * 60e3 } = {}) {
    const startedAt = Date.now();
    const users = await storage.listUsers();
    const configs = await storage.getConfigs(users.map((u) => u.id));
    const feeds = new Map(); // id -> feed, with every language anyone reads it in
    let anySections = false;
    for (const cfg of configs) {
      if (cfg?.sections?.length) anySections = true;
      for (const f of cfg?.feeds || []) {
        const known = feeds.get(f.id) || { ...f, langs: new Set() };
        if (feedTo(f)) known.langs.add(feedTo(f));
        feeds.set(f.id, known);
      }
    }
    const store = await loadArticles(true);
    const since = Date.now() - KEEP_MS;
    const fresh = [];
    let failed = 0;
    const queue = [...feeds.values()];
    await Promise.all(Array.from({ length: Math.min(12, queue.length) }, async () => {
      while (queue.length) {
        const f = queue.shift();
        try {
          for (const it of (await getFeed(f, true)).items) {
            if (it.date < since || it.date > Date.now() + 3600e3 || store.has(it.id)) continue;
            const rec = { id: it.id, feedId: f.id, title: it.title, link: it.link, date: it.date, author: it.author, summary: it.summary, image: it.image };
            store.set(it.id, rec);
            fresh.push(rec);
          }
        } catch { failed++; }
      }
    }));
    if (fresh.length) await saveArticles(fresh);

    const live = [...store.values()].filter((a) => feeds.has(a.feedId));
    const toEmbed = OPENAI_KEY && anySections ? live.filter((a) => !a.emb) : [];
    const toTranslate = OPENAI_KEY ? live.flatMap((a) => [...feeds.get(a.feedId).langs].filter((to) => trOf(a, to) == null).map((to) => ({ a, to }))) : [];
    let done = [], error = '';
    if (toEmbed.length || toTranslate.length) {
      ({ done, error } = await requestUser.run('(hourly)', () => processArticles({ toEmbed, toTranslate }, Date.now(), { budget: budgetMs, hardStop: budgetMs + 60e3 })));
      if (done.length) await saveArticles(done);
    }
    const report = { users: users.length, feeds: feeds.size, failed, fresh: fresh.length, embedded: toEmbed.filter((a) => a.emb).length, translated: toTranslate.filter(({ a, to }) => trOf(a, to) != null).length, error: error || undefined, ms: Date.now() - startedAt };
    console.log('[hourly]', JSON.stringify(report));
    return report;
  }

  // The full article body comes from the feed itself (bodies aren't stored, only the last 24h of headlines).
  async function getArticleBody(uid, id) {
    const store = await loadArticles();
    let rec = store.get(id) || (await storage.getArticle(id));
    if (!rec) return null;
    const config = await getConfig(uid);
    const feed = config.feeds.find((f) => f.id === rec.feedId);
    if (!feed) return null; // not one of this user's sources
    let content = '';
    try { content = (await getFeed(feed)).items.find((it) => it.id === id)?.content || ''; } catch {}
    return { rec, feed, config, content: content || rec.summary || '' };
  }

  /* ---------- OpenAI cost, last 30 days ---------- */
  const priceOf = (model) => (PRICE_OVERRIDE.length === 3 && PRICE_OVERRIDE.every(Number.isFinite) ? PRICE_OVERRIDE : PRICES[model.replace(/-\d{4}-\d{2}-\d{2}$/, '')]);
  const costOf = (model, t) => { const p = priceOf(model); return p ? ((t.input || 0) * p[0] + (t.cached || 0) * p[1] + (t.output || 0) * p[2]) / 1e6 : 0; };

  // Admin view: every account with its number of sources, last visit and estimated OpenAI cost (30 days).
  // Shared work (embedding an article, translating a headline) counts towards whoever's visit triggered it.
  async function getUsers() {
    const since = new Date(Date.now() - 30 * 86400e3).toISOString().slice(0, 10);
    const [users, usage] = await Promise.all([storage.listUsers(), storage.getUserUsage()]);
    const cost = new Map(), tokens = new Map();
    for (const r of usage) {
      if (r.day < since) continue;
      cost.set(r.uid, (cost.get(r.uid) || 0) + costOf(r.model, r));
      tokens.set(r.uid, (tokens.get(r.uid) || 0) + (r.input || 0) + (r.cached || 0) + (r.output || 0));
    }
    const list = users.map((u) => ({ ...u, cost: cost.get(u.id) || 0, tokens: tokens.get(u.id) || 0 }));
    for (const uid of cost.keys()) {
      if (users.some((u) => u.id === uid)) continue;
      list.push({ id: uid, email: uid === '(hourly)' ? 'Hourly refresh (shared by everyone)' : '(unknown)', cost: cost.get(uid), tokens: tokens.get(uid) });
    }
    return { days: 30, users: list.sort((a, b) => (b.lastSeen || '').localeCompare(a.lastSeen || '')) };
  }

  // Remembers each account's email, number of sources and sections, and last visit (at most every 5 minutes).
  const touched = new Map();
  function touchUser(user, cfg) {
    const now = Date.now();
    if (!cfg && now - (touched.get(user.id) || 0) < 5 * 60e3) return;
    touched.set(user.id, now);
    storage.touchUser(user.id, {
      email: user.email, lastSeen: new Date(now).toISOString(),
      ...(cfg && { feeds: cfg.feeds.length, sections: cfg.sections.length }),
    }).catch((e) => console.warn('[users]', e.message));
  }

  // AWS cost of this app's own stack (Cost Explorer, filtered by the CloudFormation stack-name tag, which must be
  // activated as a cost allocation tag). Each Cost Explorer query costs $0.01, so the answer is cached for 12 hours.
  const AWS_STACK = env.AWS_COST_STACK || '';
  async function getAwsCost(force = false) {
    if (!AWS_STACK) return null;
    const cached = await storage.getCache('awscost').catch(() => null);
    if (cached && !force && Date.now() - cached.at < 12 * 3600e3) return cached;
    try {
      const { CostExplorerClient, GetCostAndUsageCommand } = await import('@aws-sdk/client-cost-explorer');
      const ce = new CostExplorerClient({ region: 'us-east-1' });
      const day = (d) => d.toISOString().slice(0, 10);
      const now = new Date();
      const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
      const lastStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
      const tomorrow = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
      const res = await ce.send(new GetCostAndUsageCommand({
        TimePeriod: { Start: day(lastStart), End: day(tomorrow) },
        Granularity: 'MONTHLY',
        Metrics: ['UnblendedCost'],
        Filter: { Tags: { Key: 'aws:cloudformation:stack-name', Values: [AWS_STACK] } },
        GroupBy: [{ Type: 'DIMENSION', Key: 'SERVICE' }],
      }));
      const month = (start) => {
        const r = (res.ResultsByTime || []).find((x) => x.TimePeriod.Start === day(start));
        const services = (r?.Groups || []).map((g) => ({ name: g.Keys[0].replace(/^Amazon |^AWS /, ''), usd: Number(g.Metrics.UnblendedCost.Amount) || 0 }))
          .filter((x) => x.usd >= 0.005).sort((a, b) => b.usd - a.usd);
        return { total: services.reduce((n, x) => n + x.usd, 0), services };
      };
      const out = { at: Date.now(), stack: AWS_STACK, thisMonth: month(monthStart), lastMonth: month(lastStart) };
      await storage.putCache('awscost', out).catch(() => {});
      return out;
    } catch (e) {
      console.warn('[aws cost]', e.message);
      return cached || { error: e.message };
    }
  }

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
      if (!priceOf(model)) { unpriced.push(model); continue; }
      estimate += costOf(model, t);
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

  /* ---------- routes (all need a signed-in user: req.user = { id, email, admin }) ---------- */
  const json = (req) => { try { return JSON.parse(req.body || '{}'); } catch { throw httpError(400, 'Invalid JSON'); } };
  const feedLanguage = (f) => getFeed(f).then((d) => d.language.toLowerCase(), () => '');

  // Saves a user's config, embedding any new or changed section on the way (never fatal: done again on load).
  async function saveConfig(uid, cfg) {
    try { await embedSections(cfg.sections); } catch (e) { console.warn('[embed sections]', e.message); }
    await storage.saveConfig(uid, cfg);
    touchUser(currentUser.get(uid) || { id: uid }, cfg); // new source/section counts for the admin view
  }
  const currentUser = new Map(); // uid -> { id, email }, for touchUser from deep inside a request

  const routes = {
    'GET /api/config': async (req) => {
      const cfg = await getConfig(req.user.id);
      touchUser(req.user, cfg); // once per app start: last visit plus source/section counts
      return {
      ...publicConfig(cfg),
      translation: { enabled: !!OPENAI_KEY, model: MODEL, native: NATIVE, languages: LANGS },
      user: { id: req.user.id, email: req.user.email, admin: !!req.user.admin },
      accounts: auth.enabled,
      storage: storage.kind,
      };
    },

    'GET /api/admin/users': async (req) => {
      if (!req.user.admin) throw httpError(403, 'Only for admins');
      return getUsers();
    },
    'GET /api/admin/aws': async (req) => {
      if (!req.user.admin) throw httpError(403, 'Only for admins');
      return (await getAwsCost(req.query.has('refresh'))) || { off: true };
    },

    'PUT /api/config': async (req) => {
      const next = json(req);
      if (!Array.isArray(next.sections) || !Array.isArray(next.feeds)) throw httpError(400, 'Invalid config');
      if (next.feeds.length > MAX_FEEDS) throw httpError(400, `At most ${MAX_FEEDS} sources`);
      if (next.sections.length > MAX_SECTIONS) throw httpError(400, `At most ${MAX_SECTIONS} sections`);
      const prev = await getConfig(req.user.id);
      const ids = new Set();
      const cfg = {
        sections: next.sections.filter((s) => String(s.name || '').trim()).map((s) => {
          let id = String(s.id || '') || `${slug(s.name)}-${Date.now().toString(36)}`;
          if (id === ALL || ids.has(id)) id = `${slug(s.name)}-${sha(id + Math.random()).slice(0, 6)}`;
          ids.add(id);
          const sec = { id, name: String(s.name).trim().slice(0, 60), description: String(s.description || '').trim().slice(0, 300) };
          const old = prev.sections.find((o) => o.id === id); // keep its embedding if the text didn't change
          if (old?.emb && old.embKey === embKeyOf(sec)) Object.assign(sec, { emb: old.emb, embKey: old.embKey });
          return sec;
        }),
        // A feed's id follows from its URL, so the same source is the same feed for everybody.
        feeds: next.feeds.filter((f) => /^https?:\/\//i.test(String(f.url || ''))).map((f) => ({
          id: sha(String(f.url)).slice(0, 10), title: String(f.title || f.url).slice(0, 200), url: String(f.url).slice(0, 2000), to: feedTo(f),
        })).filter((f, i, all) => all.findIndex((x) => x.id === f.id) === i),
      };
      await saveConfig(req.user.id, cfg);
      return publicConfig(cfg);
    },

    // Every article of the last 24h from this user's sources, each in one of their sections. Bodies are left
    // out (see /api/article), which keeps this response small.
    // Plain = stored only (instant). ?sort fetches the feeds (10-min cache) and processes what's new; ?refresh skips the cache.
    'GET /api/articles': async (req) => (!(req.query.has('refresh') || req.query.has('sort')) || req.query.has('section')
      ? getStoredArticles(req.user.id, req.query)
      : getArticles(req.user.id, req.query.has('refresh'), req.query)),

    'GET /api/article': async (req) => {
      const found = await getArticleBody(req.user.id, String(req.query.get('id')));
      if (!found) throw httpError(404, 'This article is older than 24 hours');
      return { id: found.rec.id, content: found.content };
    },

    'GET /api/probe': async (req) => {
      const data = parseFeed(await fetchText(String(req.query.get('url') || '')), { id: 'probe' });
      if (!data.items.length && !data.title) throw httpError(422, 'No feed found at that URL');
      return { title: data.title, language: data.language, count: data.items.length };
    },

    'POST /api/translate': async (req) => {
      if (!OPENAI_KEY) throw httpError(503, 'No OpenAI API key configured');
      const { texts, html, to = 'en' } = json(req);
      if (!Array.isArray(texts) || texts.length > 400 || !langOk(String(to))) throw httpError(400, 'Bad request');
      return { texts: await translateAll(texts.map((t) => String(t).slice(0, 8000)), !!html, String(to)) };
    },

    // The OpenAI bill is the app owner's, for everyone: only admins (ADMIN_EMAILS) see it.
    'GET /api/usage': async (req) => {
      if (!req.user.admin) throw httpError(403, 'Only for admins');
      return getUsage();
    },

    // Read/seen ids, synced across this user's devices.
    'GET /api/state': async (req) => storage.getState(req.user.id),
    'POST /api/state': async (req) => {
      const { seen = [], read = [] } = json(req);
      const clean = (a) => (Array.isArray(a) ? a : []).map(String).filter((id) => /^[a-f0-9]{16}$/.test(id)).slice(0, 2000);
      await storage.addState(req.user.id, { seen: clean(seen), read: clean(read) });
      return { ok: true };
    },

    // 👍 / 👎 per user and article, kept forever, with one full copy of the article (including its body and
    // embedding), since the article itself disappears after 24h. value: null undoes a reaction.
    'GET /api/reactions': async (req) => ({ reactions: await storage.getReactions(req.user.id, req.query.has('full')) }),
    'POST /api/reactions': async (req) => {
      const { id, value = null, article } = json(req);
      if (!/^[a-f0-9]{16}$/.test(String(id))) throw httpError(400, 'Bad article id');
      if (value !== null && value !== 'up' && value !== 'down') throw httpError(400, 'value must be "up", "down" or null');
      let snapshot;
      if (value) {
        const found = await getArticleBody(req.user.id, String(id));
        if (found) {
          const { rec, feed, config, content } = found;
          const section = config.sections.find((s) => s.id === sectionAssigner(config.sections)(rec));
          snapshot = {
            title: rec.title, ...(feedTo(feed) && trOf(rec, feedTo(feed)) && { titleTranslated: trOf(rec, feedTo(feed)), translatedTo: feedTo(feed) }), link: rec.link, image: rec.image, date: rec.date, author: rec.author,
            summary: rec.summary, content: content.slice(0, 80000), feedId: rec.feedId, feed: feed.title, feedUrl: feed.url,
            section: section?.name, ...(rec.emb && { emb: rec.emb, embModel: `${EMBED_MODEL}@${EMBED_DIMS}` }),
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
      await storage.setReaction(req.user.id, String(id), value, snapshot);
      return { ok: true, id, value };
    },

    // Adds the feeds of an uploaded OPML (the file isn't kept). Folders are ignored: articles go into your
    // sections by topic. A feed's declared language decides whether it gets translated.
    'POST /api/import-opml': async (req) => {
      const config = await getConfig(req.user.id);
      let imported;
      try { imported = parseOpml(req.body); } catch { imported = []; }
      if (!imported.length) throw httpError(422, 'No feeds found in that file');
      const known = new Set(config.feeds.map((f) => f.url));
      const fresh = imported.filter((f) => !known.has(f.url) && /^https?:\/\//i.test(f.url)).slice(0, Math.max(0, MAX_FEEDS - config.feeds.length));
      const langs = await Promise.all(fresh.map((f) => (f.explicitTranslate ? '' : feedLanguage(f))));
      fresh.forEach((f, i) => {
        const to = f.explicitTo ? f.to : langs[i] && !isNative(langs[i]) ? langOk(NATIVE[0]) || 'en' : '';
        config.feeds.push({ id: f.id, title: f.title.slice(0, 200), url: f.url, to });
      });
      await saveConfig(req.user.id, config);
      return { ...publicConfig(config), summary: { added: fresh.length, skipped: imported.length - fresh.length } };
    },

    'GET /api/opml': async (req) => ({
      raw: true,
      headers: {
        'Content-Type': 'text/x-opml; charset=utf-8',
        'Content-Disposition': `attachment; filename="hourss-subscriptions-${new Date().toISOString().slice(0, 10)}.opml"`,
      },
      body: toOpml(await getConfig(req.user.id)),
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
    const key = `${req.method} ${req.path}`;
    try {
      // Login, sign-up and the Google redirect work without a session.
      const open = auth.routes[key];
      if (open) {
        const out = await open(req, req.method === 'POST' ? json(req) : {});
        if (out.redirect) return { status: 302, headers: { Location: out.redirect, 'Cache-Control': 'no-store' }, body: '', ...(out.cookies && { cookies: out.cookies }) };
        return jsonResponse(200, out.body, out.cookies);
      }
      const route = routes[key];
      if (!route) return req.method === 'GET' ? serveStatic(req.path) : jsonResponse(404, { error: 'Not found' });
      req.user = auth.userOf(req);
      if (!req.user) return jsonResponse(401, { error: 'auth' });
      currentUser.set(req.user.id, req.user);
      if (key !== 'GET /api/config') touchUser(req.user);
      const out = await requestUser.run(req.user.id, () => route(req));
      if (out?.raw) return { status: 200, headers: out.headers, body: out.body };
      return jsonResponse(200, out);
    } catch (e) {
      if (!e.status) console.error(`[${key}]`, e.message);
      return jsonResponse(e.status || 500, { error: e.message });
    }
  }

  return { handle, refreshAll, info: { model: MODEL, embedModel: EMBED_MODEL, translation: !!OPENAI_KEY, accounts: auth.enabled, google: auth.google, storage: storage.kind } };
}
