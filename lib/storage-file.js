// Local storage: plain JSON files in one directory.
import fs from 'node:fs/promises';
import fss from 'node:fs';
import path from 'node:path';

const TR_TTL = 48 * 3600e3;   // translations: only the last 24h of articles is shown
const STATE_TTL = 3 * 86400e3; // seen/read ids

const readJson = (file, fallback) => {
  try { return JSON.parse(fss.readFileSync(file, 'utf8')); } catch { return fallback; }
};

export function createFileStorage(dir) {
  fss.mkdirSync(dir, { recursive: true });
  const files = {
    config: path.join(dir, 'feeds.json'),
    tr: path.join(dir, 'translations.json'),
    state: path.join(dir, 'state.json'),
    reactions: path.join(dir, 'reactions.json'),
  };

  let config = readJson(files.config, null);
  const tr = readJson(files.tr, {}); // key -> [translation, savedAt]
  for (const k in tr) if (!Array.isArray(tr[k])) tr[k] = [tr[k], Date.now()]; // old format
  const state = readJson(files.state, { seen: {}, read: {} }); // kind -> { id: savedAt }
  const reactions = readJson(files.reactions, {}); // id -> { v, at, article } (kept forever)

  // Debounced writers so bursts of updates become one write.
  const timers = {};
  const later = (name, fn, ms = 1500) => {
    clearTimeout(timers[name]);
    timers[name] = setTimeout(() => fn().catch((e) => console.error(`[storage] ${name}:`, e.message)), ms);
  };
  const writeTr = () => later('tr', () => fs.writeFile(files.tr, JSON.stringify(tr)));
  const writeState = () => later('state', () => fs.writeFile(files.state, JSON.stringify(state)));
  const writeReactions = () => later('reactions', () => fs.writeFile(files.reactions, JSON.stringify(reactions, null, 2)), 300);

  function prune() {
    const now = Date.now();
    let n = 0;
    for (const k in tr) if (tr[k][1] < now - TR_TTL) { delete tr[k]; n++; }
    for (const kind of ['seen', 'read']) for (const id in state[kind]) if (state[kind][id] < now - STATE_TTL) delete state[kind][id];
    if (n) console.log(`[storage] pruned ${n} old translations`);
    writeTr(); writeState();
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
    async getTranslations(keys) {
      const out = new Map();
      for (const k of keys) if (tr[k]) out.set(k, tr[k][0]);
      return out;
    },
    async putTranslations(entries) {
      const now = Date.now();
      for (const [k, v] of entries) tr[k] = [v, now];
      writeTr();
    },
    async getState() {
      return { seen: Object.keys(state.seen), read: Object.keys(state.read) };
    },
    async addState({ seen = [], read = [] }) {
      const now = Date.now();
      for (const id of seen) state.seen[id] = now;
      for (const id of read) state.read[id] = now;
      writeState();
    },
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
