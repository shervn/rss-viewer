// Local storage: plain JSON files in one directory.
//   feeds.json         sources and sections (permanent)
//   articles.json      the last 24h of articles, with their section and English headline
//   translations.json  translated article bodies (24h)
//   state.json         seen/read ids (24h)
//   usage.json         OpenAI tokens per day and model (40 days)
//   reactions.json     👍/👎 with a full copy of the article (kept forever, separate file)
import fs from 'node:fs/promises';
import fss from 'node:fs';
import path from 'node:path';

const DAY = 86400e3;
const USAGE_DAYS = 40;

const readJson = (file, fallback) => {
  try { return JSON.parse(fss.readFileSync(file, 'utf8')); } catch { return fallback; }
};

export function createFileStorage(dir) {
  fss.mkdirSync(dir, { recursive: true });
  const files = {
    config: path.join(dir, 'feeds.json'),
    articles: path.join(dir, 'articles.json'),
    tr: path.join(dir, 'translations.json'),
    state: path.join(dir, 'state.json'),
    usage: path.join(dir, 'usage.json'),
    reactions: path.join(dir, 'reactions.json'),
  };

  let config = readJson(files.config, null);
  const articles = readJson(files.articles, {}); // id -> record
  const tr = readJson(files.tr, {}); // key -> [translation, savedAt]
  for (const k in tr) if (!Array.isArray(tr[k])) delete tr[k]; // old format
  const state = readJson(files.state, { seen: {}, read: {} }); // kind -> { id: savedAt }
  const usage = readJson(files.usage, {}); // "day#model" -> { day, model, input, cached, output }
  const reactions = readJson(files.reactions, {}); // id -> { v, at, article } (kept forever)

  // Debounced writers so bursts of updates become one write.
  const timers = {};
  const later = (name, fn, ms = 1500) => {
    clearTimeout(timers[name]);
    timers[name] = setTimeout(() => fn().catch((e) => console.error(`[storage] ${name}:`, e.message)), ms);
  };
  const write = (name, data, ms) => later(name, () => fs.writeFile(files[name], JSON.stringify(data)), ms);
  const writeReactions = () => later('reactions', () => fs.writeFile(files.reactions, JSON.stringify(reactions, null, 2)), 300);

  // Everything except the sources and reactions only lives for 24h.
  function prune() {
    const now = Date.now();
    for (const id in articles) if (articles[id].date < now - DAY) delete articles[id];
    for (const k in tr) if (tr[k][1] < now - DAY) delete tr[k];
    for (const kind of ['seen', 'read']) for (const id in state[kind]) if (state[kind][id] < now - DAY) delete state[kind][id];
    const oldest = new Date(now - USAGE_DAYS * DAY).toISOString().slice(0, 10);
    for (const k in usage) if (usage[k].day < oldest) delete usage[k];
    write('articles', articles); write('tr', tr); write('state', state); write('usage', usage);
  }
  setTimeout(prune, 5000).unref();
  setInterval(prune, 3600e3).unref();

  return {
    kind: 'file',
    async getConfig() { return config; },
    async saveConfig(next) {
      config = next;
      await fs.writeFile(files.config, JSON.stringify(next, null, 2));
    },

    async getArticles() {
      const since = Date.now() - DAY;
      return Object.values(articles).filter((a) => a.date >= since).map((a) => ({ ...a }));
    },
    async getArticle(id) { return articles[id] ? { ...articles[id] } : null; },
    async putArticles(list) {
      for (const a of list) articles[a.id] = { ...a };
      write('articles', articles);
    },

    async getTranslations(keys) {
      const out = new Map();
      const since = Date.now() - DAY;
      for (const k of keys) if (tr[k] && tr[k][1] >= since) out.set(k, tr[k][0]);
      return out;
    },
    async putTranslations(entries) {
      const now = Date.now();
      for (const [k, v] of entries) tr[k] = [v, now];
      write('tr', tr);
    },

    async getState() {
      return { seen: Object.keys(state.seen), read: Object.keys(state.read) };
    },
    async addState({ seen = [], read = [] }) {
      const now = Date.now();
      for (const id of seen) state.seen[id] = now;
      for (const id of read) state.read[id] = now;
      write('state', state);
    },

    async addUsage(day, model, { input = 0, cached = 0, output = 0 }) {
      const u = (usage[`${day}#${model}`] ||= { day, model, input: 0, cached: 0, output: 0 });
      u.input += input; u.cached += cached; u.output += output;
      write('usage', usage);
    },
    async getUsage() { return Object.values(usage); },

    async getReactions(full = false) {
      return Object.entries(reactions).map(([id, r]) => (full ? { id, ...r } : { id, v: r.v }));
    },
    async setReaction(id, value, article) {
      if (!value) delete reactions[id];
      else reactions[id] = { v: value, at: new Date().toISOString(), ...(article && { article }) };
      writeReactions();
    },
  };
}
