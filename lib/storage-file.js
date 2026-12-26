// Local storage: plain JSON files in one directory. Same interface as storage-dynamo.js.
//   users.json         per user: sources and sections (permanent)
//   articles.json      the last 24h of articles, shared: English headline and embedding
//   translations.json  translated article bodies (24h)
//   state.json         per user: seen/read ids (24h)
//   usage.json         OpenAI tokens per day and model, also per user (40 days)
//   accounts.json      per user: email, last visit, number of sources/sections (permanent)
//   reactions.json     per user: 👍/👎 (kept forever)
//   posts.json         a full copy of every article someone reacted to (kept forever)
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
  const files = Object.fromEntries(['users', 'accounts', 'articles', 'translations', 'state', 'usage', 'uusage', 'reactions', 'posts']
    .map((n) => [n, path.join(dir, `${n}.json`)]));

  const users = readJson(files.users, {});         // uid -> config
  const articles = readJson(files.articles, {});   // id -> record
  const tr = readJson(files.translations, {});     // key -> [translation, savedAt]
  const state = readJson(files.state, {});         // uid -> { seen: { id: savedAt }, read: { id: savedAt } }
  const usage = readJson(files.usage, {});         // "day#model" -> { day, model, input, cached, output }
  const reactions = readJson(files.reactions, {}); // uid -> { id: { v, at } }
  const posts = readJson(files.posts, {});         // id -> article copy
  const accounts = readJson(files.accounts, {});   // uid -> { email, lastSeen, feeds, sections, createdAt }
  const uusage = readJson(files.uusage, {});       // "uid#day#model" -> { uid, day, model, input, cached, output }

  // Debounced writers so bursts of updates become one write.
  const timers = {};
  const data = { users, accounts, articles, translations: tr, state, usage, uusage, reactions, posts };
  const write = (name, ms = 1500) => {
    clearTimeout(timers[name]);
    timers[name] = setTimeout(() => fs.writeFile(files[name], JSON.stringify(data[name])).catch((e) => console.error(`[storage] ${name}:`, e.message)), ms);
  };

  // Everything except configs, reactions and posts only lives for 24h.
  function prune() {
    const now = Date.now();
    for (const id in articles) if (articles[id].date < now - DAY) delete articles[id];
    for (const k in tr) if (tr[k][1] < now - DAY) delete tr[k];
    for (const uid in state) for (const kind of ['seen', 'read']) for (const id in state[uid][kind]) if (state[uid][kind][id] < now - DAY) delete state[uid][kind][id];
    const oldest = new Date(now - USAGE_DAYS * DAY).toISOString().slice(0, 10);
    for (const k in usage) if (usage[k].day < oldest) delete usage[k];
    for (const k in uusage) if (uusage[k].day < oldest) delete uusage[k];
    ['articles', 'translations', 'state', 'usage', 'uusage'].forEach((n) => write(n));
  }
  setTimeout(prune, 5000).unref();
  setInterval(prune, 3600e3).unref();

  const cacheMem = new Map();
  let articlesVersion = 0; // one process: the stamp only needs to live in memory
  const userState = (uid) => (state[uid] ||= { seen: {}, read: {} });

  return {
    kind: 'file',
    async getConfig(uid) { return users[uid] ? structuredClone(users[uid]) : null; },
    async getConfigs(uids) { return uids.map((uid) => users[uid]).filter(Boolean).map((c) => structuredClone(c)); },
    async saveConfig(uid, cfg) { users[uid] = structuredClone(cfg); write('users', 200); },

    async getState(uid) {
      const s = userState(uid);
      return { seen: Object.keys(s.seen), read: Object.keys(s.read) };
    },
    async addState(uid, { seen = [], read = [] }) {
      const s = userState(uid), now = Date.now();
      for (const id of seen) s.seen[id] = now;
      for (const id of read) s.read[id] = now;
      write('state');
    },

    async getArticles() {
      const since = Date.now() - DAY;
      return Object.values(articles).filter((a) => a.date >= since).map((a) => ({ ...a }));
    },
    async getArticle(id) { return articles[id] ? { ...articles[id] } : null; },
    async putArticles(list) {
      for (const a of list) articles[a.id] = { ...a };
      write('articles');
    },

    async getCache(key) { return cacheMem.get(key) ?? null; },
    async putCache(key, value) { cacheMem.set(key, value); },
    async getArticlesVersion() { return articlesVersion; },
    async bumpArticlesVersion() { return ++articlesVersion; },

    async getTranslations(keys) {
      const out = new Map();
      const since = Date.now() - DAY;
      for (const k of keys) if (tr[k] && tr[k][1] >= since) out.set(k, tr[k][0]);
      return out;
    },
    async putTranslations(entries) {
      const now = Date.now();
      for (const [k, v] of entries) tr[k] = [v, now];
      write('translations');
    },

    async addUsage(day, model, { input = 0, cached = 0, output = 0 }, uid) {
      const add = (map, key, base) => { const u = (map[key] ||= { ...base, input: 0, cached: 0, output: 0 }); u.input += input; u.cached += cached; u.output += output; };
      add(usage, `${day}#${model}`, { day, model });
      if (uid) { add(uusage, `${uid}#${day}#${model}`, { uid, day, model }); write('uusage'); }
      write('usage');
    },
    async getUsage() { return Object.values(usage); },
    async getUserUsage() { return Object.values(uusage); },
    async touchUser(uid, fields) {
      const a = (accounts[uid] ||= { createdAt: new Date().toISOString() });
      for (const [k, v] of Object.entries(fields)) if (v !== undefined) a[k] = v;
      write('accounts', 500);
    },
    async listUsers() { return Object.entries(accounts).map(([id, a]) => ({ id, ...a })); },

    async getReactions(uid, full = false) {
      return Object.entries(reactions[uid] || {}).map(([id, r]) => (full ? { id, ...r, ...(posts[id] && { article: posts[id] }) } : { id, v: r.v }));
    },
    async setReaction(uid, id, value, article) {
      const mine = (reactions[uid] ||= {});
      if (!value) delete mine[id];
      else mine[id] = { v: value, at: new Date().toISOString() };
      if (value && article && !posts[id]) { posts[id] = article; write('posts', 300); }
      write('reactions', 300);
    },
  };
}
