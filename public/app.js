// Reader — mobile-first RSS client. Categories are horizontal pages (swipe to switch).
const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const state = {
  config: null,
  index: Number(localStorage.getItem('catIndex') || 0),
  cats: {},            // catId -> { items, errors, loading, time }
  tr: new Map(),       // original text -> English
  translating: new Set(),
};
const readSet = new Set(JSON.parse(localStorage.getItem('read') || '[]'));
const saveRead = () => localStorage.setItem('read', JSON.stringify([...readSet].slice(-4000)));

// "Seen" = scrolled past on screen (or opened). Seen articles can be shown, dimmed or hidden.
const seenSet = new Set(JSON.parse(localStorage.getItem('seen') || '[]'));
let seenSaveTimer;
const saveSeen = () => {
  clearTimeout(seenSaveTimer);
  seenSaveTimer = setTimeout(() => localStorage.setItem('seen', JSON.stringify([...seenSet].slice(-6000))), 400);
};
const isSeen = (id) => seenSet.has(id) || readSet.has(id);
state.seenMode = ['show', 'dim', 'hide'].includes(localStorage.getItem('seenMode')) ? localStorage.getItem('seenMode') : 'dim';
document.body.dataset.seen = state.seenMode;

const pager = $('#pager'), tabs = $('#tabs'), indicator = $('#indicator');
let pages = [], tabEls = [];

/* ------------------------------ API ------------------------------ */
async function api(path, opts = {}) {
  const res = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...opts });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && data.error === 'auth') { showLogin(); throw new Error('Please log in'); }
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

/* ----------------------- read/seen sync across devices ----------------------- */
// Local sets stay the source of truth for instant UI; the server merges ids from every device.
const pending = { seen: new Set(), read: new Set() };
let syncTimer;
function queueSync(kind, id) {
  pending[kind].add(id);
  clearTimeout(syncTimer);
  syncTimer = setTimeout(pushState, 2000);
}
function pushState(keepalive = false) {
  clearTimeout(syncTimer);
  const body = { seen: [...pending.seen].slice(0, 1500), read: [...pending.read].slice(0, 500) }; // server takes ≤2000 per call
  if (!body.seen.length && !body.read.length) return;
  body.seen.forEach((id) => pending.seen.delete(id)); body.read.forEach((id) => pending.read.delete(id));
  fetch('/api/state', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), keepalive })
    .then((r) => { if (!r.ok) throw new Error(); if (pending.seen.size || pending.read.size) pushState(keepalive); })
    .catch(() => { body.seen.forEach((id) => pending.seen.add(id)); body.read.forEach((id) => pending.read.add(id)); }); // retry later
}
async function pullState() {
  try {
    const { seen = [], read = [] } = await api('/api/state');
    seen.forEach((id) => seenSet.add(id)); read.forEach((id) => readSet.add(id));
    saveSeen(); saveRead();
    // Push anything this device knew that the server didn't (e.g. from before sync existed).
    const server = new Set([...seen, ...read]);
    for (const id of seenSet) if (!server.has(id)) pending.seen.add(id);
    for (const id of readSet) if (!server.has(id)) pending.read.add(id);
    pushState();
  } catch {}
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') pushState(true); // flush before the app is backgrounded
  else if (state.config) pullState();                         // pick up what other devices saw
});

/* ------------------------------ 👍 / 👎 reactions ------------------------------ */
// Stored server-side forever (with an article snapshot), so they can be used later.
state.reactions = new Map(); // article id -> 'up' | 'down'
const THUMB_UP = '<svg viewBox="0 0 24 24"><path d="M7 10v11H4a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1h3z"/><path d="M7 10l4.2-7.4a1.9 1.9 0 0 1 3.5 1.3L14 9h5.3a2 2 0 0 1 2 2.4l-1.5 7.5a2.5 2.5 0 0 1-2.4 2.1H7"/></svg>';
const THUMB_DOWN = '<svg viewBox="0 0 24 24"><path d="M17 14V3h3a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1h-3z"/><path d="M17 14l-4.2 7.4a1.9 1.9 0 0 1-3.5-1.3L10 15H4.7a2 2 0 0 1-2-2.4l1.5-7.5A2.5 2.5 0 0 1 6.6 3H17"/></svg>';

function reactHtml(id) {
  const v = state.reactions.get(id);
  const btn = (r, icon, label) =>
    `<button data-r="${r}" class="${v === r ? 'on' : ''}" aria-pressed="${v === r}" aria-label="${label}" title="${label}">${icon}</button>`;
  return `<div class="react" data-id="${id}">${btn('up', THUMB_UP, 'Like')}${btn('down', THUMB_DOWN, 'Dislike')}</div>`;
}
function syncReactionButtons(id) {
  const v = state.reactions.get(id);
  document.querySelectorAll(`.react[data-id="${id}"] button`).forEach((b) => {
    b.classList.toggle('on', b.dataset.r === v);
    b.setAttribute('aria-pressed', b.dataset.r === v);
  });
}
function findItem(id) {
  if (current?.item.id === id) return current.item;
  for (const s of Object.values(state.cats)) { const it = s.items?.find((x) => x.id === id); if (it) return it; }
}
async function toggleReaction(item, r) {
  if (!item) return;
  const before = state.reactions.get(item.id);
  const next = before === r ? null : r; // tap again to remove, tap the other to switch
  next ? state.reactions.set(item.id, next) : state.reactions.delete(item.id);
  syncReactionButtons(item.id);
  const feed = feedById(item.feedId);
  const category = state.config.categories.find((c) => c.feeds.some((f) => f.id === item.feedId))?.name;
  try {
    await api('/api/reactions', {
      method: 'POST',
      body: JSON.stringify({
        id: item.id, value: next,
        article: { title: item.title, link: item.link, image: item.image, feedId: item.feedId, feed: feed?.title, category, date: item.date },
      }),
    });
  } catch (e) {
    before ? state.reactions.set(item.id, before) : state.reactions.delete(item.id); // undo on failure
    syncReactionButtons(item.id);
    toast(`Couldn't save reaction: ${e.message}`);
  }
}
async function loadReactions() {
  try {
    const { reactions = [] } = await api('/api/reactions');
    state.reactions = new Map(reactions.map((r) => [r.id, r.v]));
  } catch {}
}

/* ------------------------------ login ------------------------------ */
function showLogin() {
  if ($('#login')) return;
  document.body.insertAdjacentHTML('beforeend', `
    <form class="login" id="login">
      <div class="login-box">
        ${$('.asterisk').outerHTML}
        <h2>Reader</h2>
        <p>${esc(location.host)}</p>
        <input class="field" type="password" name="password" placeholder="Password" autocomplete="current-password" required autofocus>
        <button class="btn" type="submit">Log in</button>
        <div class="login-err" aria-live="polite"></div>
      </div>
    </form>`);
  $('#login').addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.target, err = $('.login-err', form);
    err.textContent = '';
    try {
      const res = await fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: form.password.value }) });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'Login failed');
      location.reload();
    } catch (ex) {
      err.textContent = ex.message;
      form.password.select();
    }
  });
}
// Translation goes out in small batches (a few in parallel) so every request finishes well inside
// API Gateway's 30 s limit; onBatch lets callers show results as soon as each batch lands.
const TR_BATCH = 40, TR_PARALLEL = 3;
async function translate(texts, html = false, onBatch) {
  const out = new Array(texts.length);
  const batches = [];
  for (let i = 0; i < texts.length; i += TR_BATCH) batches.push(i);
  let failure;
  await Promise.all(Array.from({ length: Math.min(TR_PARALLEL, batches.length) }, async () => {
    while (batches.length) {
      const start = batches.shift();
      const part = texts.slice(start, start + TR_BATCH);
      try {
        const { texts: res } = await api('/api/translate', { method: 'POST', body: JSON.stringify({ texts: part, html }) });
        res.forEach((t, j) => (out[start + j] = t));
        onBatch?.(part, res);
      } catch (e) { failure = e; }
    }
  }));
  if (failure && out.every((t) => t === undefined)) throw failure;
  return out.map((t, i) => t ?? texts[i]); // a failed batch falls back to the original text
}

/* ----------------------------- utilities ----------------------------- */
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg; t.classList.add('show');
  clearTimeout(toast.timer); toast.timer = setTimeout(() => t.classList.remove('show'), Math.max(2600, msg.length * 60));
}
function ago(ts) {
  if (!ts) return '';
  const s = (Date.now() - ts) / 1000;
  if (s < 60) return 'now';
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  if (s < 7 * 86400) return `${Math.floor(s / 86400)}d`;
  return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}
const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } };
const feedById = (id) => state.config.categories.flatMap((c) => c.feeds).find((f) => f.id === id);
const lerp = (a, b, t) => a + (b - a) * t;
function favicon(feed, item) {
  const host = hostOf(item?.link || feed?.url);
  const letter = esc((feed?.title || '?').trim()[0]?.toUpperCase() || '?');
  return `<span class="fav">${letter}${host ? `<img class="fav" src="https://www.google.com/s2/favicons?domain=${esc(host)}&sz=64" alt="" loading="lazy" onerror="this.remove()" style="position:absolute">` : ''}</span>`;
}
const GLOBE = '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/></svg>';
const SPIN = '<svg viewBox="0 0 24 24"><path d="M20 11a8 8 0 1 0-2.34 5.66"/><path d="M20 4v7h-7"/></svg>';

/* ----------------------------- sanitizer ----------------------------- */
const ALLOWED = new Set(['p', 'br', 'a', 'strong', 'b', 'em', 'i', 'u', 's', 'ul', 'ol', 'li', 'blockquote', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'img', 'figure', 'figcaption', 'pre', 'code', 'table', 'thead', 'tbody', 'tr', 'td', 'th', 'hr', 'sup', 'sub', 'small', 'mark', 'span', 'div']);
const DROP = new Set(['script', 'style', 'iframe', 'object', 'embed', 'form', 'input', 'button', 'select', 'textarea', 'svg', 'math', 'noscript', 'link', 'meta', 'video', 'audio', 'canvas', 'template']);
function sanitize(html, base, skipImg) {
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html');
  const frag = document.createDocumentFragment();
  const abs = (u) => { try { return new URL(u, base).href; } catch { return ''; } };
  const walk = (src, dest) => {
    for (const n of src.childNodes) {
      if (n.nodeType === 3) { dest.appendChild(document.createTextNode(n.textContent)); continue; }
      if (n.nodeType !== 1) continue;
      const tag = n.tagName.toLowerCase();
      if (DROP.has(tag)) continue;
      if (!ALLOWED.has(tag)) { walk(n, dest); continue; }
      if (tag === 'img') {
        const srcUrl = abs(n.getAttribute('src') || n.getAttribute('data-src') || '');
        const w = Number(n.getAttribute('width')), h = Number(n.getAttribute('height'));
        if (!/^https?:/.test(srcUrl) || (w && w < 4) || (h && h < 4) || srcUrl === skipImg) continue;
        const img = document.createElement('img');
        img.src = srcUrl; img.alt = n.getAttribute('alt') || ''; img.loading = 'lazy'; img.referrerPolicy = 'no-referrer';
        img.onerror = () => img.remove();
        dest.appendChild(img); continue;
      }
      const el = document.createElement(tag);
      if (tag === 'a') {
        const href = abs(n.getAttribute('href') || '');
        if (/^(https?|mailto):/.test(href)) { el.href = href; el.target = '_blank'; el.rel = 'noopener noreferrer'; }
      }
      walk(n, el);
      dest.appendChild(el);
    }
  };
  walk(doc.body, frag);
  return frag;
}

/* ------------------------------ layout ------------------------------ */
function measureHeader() {
  document.documentElement.style.setProperty('--header-h', `${$('.topbar').offsetHeight}px`);
}
function buildShell() {
  const cats = state.config.categories;
  tabs.querySelectorAll('.tab').forEach((t) => t.remove());
  pager.innerHTML = '';
  highlighted = -1; // new tab elements: highlight() must run again
  tabEls = cats.map((c, i) => {
    const b = document.createElement('button');
    b.className = 'tab'; b.role = 'tab'; b.textContent = c.name;
    b.onclick = () => goTo(i);
    tabs.insertBefore(b, indicator);
    return b;
  });
  pages = cats.map((c) => {
    const p = document.createElement('section');
    p.className = 'page'; p.dataset.cat = c.id;
    p.innerHTML = `<div class="ptr">${SPIN}</div><div class="page-inner"></div>`;
    attachPullToRefresh(p, c.id);
    pager.appendChild(p);
    renderPage(c.id);
    return p;
  });
  if (!cats.length) {
    pager.innerHTML = `<section class="page"><div class="empty"><div class="big">📭</div>No sources yet.<br>Tap the sliders icon to add feeds or import OPML.</div></section>`;
  }
  state.index = Math.min(state.index, Math.max(0, cats.length - 1));
  measureHeader();
  requestAnimationFrame(() => {
    pager.scrollLeft = state.index * pager.clientWidth;
    setActive(state.index, true);
    updateIndicator();
  });
}

// Tab clicks and arrow keys: a short fade-and-slide straight to the target page, instead of
// smooth-scrolling through every page in between. Touch swipes keep the native scroll.
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');
let jumping = false;
async function goTo(i) {
  i = Math.max(0, Math.min(tabEls.length - 1, i));
  if (i === state.index || jumping) return;
  const dir = Math.sign(i - state.index);
  jumping = true;
  indicator.classList.add('glide'); // let the pastel chip glide to the new tab
  highlight(i);
  try {
    if (!reduceMotion.matches) {
      await pager.animate([{ opacity: 1, transform: 'none' }, { opacity: 0, transform: `translateX(${-dir * 28}px)` }],
        { duration: 110, easing: 'ease-in' }).finished;
    }
    pager.style.scrollSnapType = 'none'; // so the jump isn't re-snapped mid-way
    pager.scrollLeft = i * pager.clientWidth;
    pager.style.scrollSnapType = '';
    updateIndicator();
    setActive(i);
    if (!reduceMotion.matches) {
      await pager.animate([{ opacity: 0, transform: `translateX(${dir * 28}px)` }, { opacity: 1, transform: 'none' }],
        { duration: 200, easing: 'cubic-bezier(.2,.8,.2,1)' }).finished;
    }
  } finally {
    jumping = false;
    setTimeout(() => indicator.classList.remove('glide'), 260);
  }
}

function updateIndicator() {
  if (!tabEls.length) return;
  const p = pager.scrollLeft / pager.clientWidth;
  const i = Math.max(0, Math.min(tabEls.length - 1, Math.floor(p)));
  const j = Math.min(tabEls.length - 1, i + 1);
  const f = Math.max(0, Math.min(1, p - i));
  const a = tabEls[i], b = tabEls[j];
  // The pill sits behind the tab text and blends between the two categories' pastels while swiping.
  indicator.style.width = `${lerp(a.offsetWidth, b.offsetWidth, f)}px`;
  indicator.style.transform = `translateX(${lerp(a.offsetLeft, b.offsetLeft, f)}px)`;
  indicator.style.backgroundColor = mixHex(pastelFor(i), pastelFor(j), f);
}

// shervn.com's pastel palette, assigned by position like the site's menu.
const PASTELS = ['#deefd9', '#a7b5d5', '#e6e6cc', '#f0d9c9', '#d9c9e6', '#e6c9d1', '#c9e6e0', '#ecdcc0'];
const pastelFor = (i) => PASTELS[i % PASTELS.length];
function mixHex(c1, c2, t) {
  const p = (c) => [1, 3, 5].map((k) => parseInt(c.slice(k, k + 2), 16));
  const [a, b] = [p(c1), p(c2)];
  return `rgb(${a.map((v, k) => Math.round(lerp(v, b[k], t))).join(',')})`;
}

/* ------------------------------ theme (same switch as shervn.com) ------------------------------ */
const SUN = '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>';
const MOON = '<svg viewBox="0 0 24 24"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg>';
function applyTheme(theme, save) {
  document.documentElement.dataset.theme = theme;
  document.getElementById('themeColor').content = theme === 'dark' ? '#121212' : '#ffffff';
  $('#themeBtn').innerHTML = theme === 'dark' ? SUN : MOON;
  if (save) localStorage.setItem('theme', theme);
}
applyTheme(document.documentElement.dataset.theme || 'dark');
$('#themeBtn').onclick = () => applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark', true);

// Visual "which category is current": title, selected tab, tab-bar position, focus.
// Runs as soon as a swipe passes halfway, so the header never lags behind the page.
let highlighted = -1;
function highlight(i, instant) {
  const cat = state.config.categories[i];
  if (!cat || i === highlighted) return;
  const first = highlighted === -1;
  highlighted = i;
  const title = $('#catTitle');
  title.textContent = cat.name;
  if (!first && !reduceMotion.matches) title.animate([{ opacity: 0, transform: 'translateY(4px)' }, { opacity: 1, transform: 'none' }], { duration: 180, easing: 'ease-out' });
  document.title = `${cat.name} · Reader`;
  tabEls.forEach((t, k) => {
    t.setAttribute('aria-selected', k === i);
    t.tabIndex = k === i ? 0 : -1; // roving tabindex: only the current tab is in the Tab order
  });
  const t = tabEls[i];
  tabs.scrollTo({ left: t.offsetLeft - (tabs.clientWidth - t.offsetWidth) / 2, behavior: instant ? 'auto' : 'smooth' });
  // If a tab (or any header control) had focus from an earlier click, move focus along with the
  // selection so the old element doesn't keep a focus ring after arrow-key navigation.
  const a = document.activeElement;
  if (a?.classList.contains('tab')) t.focus({ preventScroll: true });
  else if (a && a !== document.body && a.closest('.topbar')) a.blur();
}

function setActive(i, force) {
  if (i === state.index && !force) return;
  state.index = i;
  localStorage.setItem('catIndex', i);
  const cat = state.config.categories[i];
  if (!cat) return;
  highlight(i, force);
  loadCategory(cat.id);
  // Warm neighbors so swiping feels instant.
  setTimeout(() => {
    [i - 1, i + 1].forEach((k) => state.config.categories[k] && loadCategory(state.config.categories[k].id));
  }, 600);
}

let scrollRaf = 0, settleTimer = 0;
pager.addEventListener('scroll', () => {
  if (jumping) return; // goTo() drives the header itself
  cancelAnimationFrame(scrollRaf);
  scrollRaf = requestAnimationFrame(() => {
    updateIndicator();
    highlight(Math.round(pager.scrollLeft / pager.clientWidth)); // header follows the swipe live
  });
  clearTimeout(settleTimer);
  settleTimer = setTimeout(() => setActive(Math.round(pager.scrollLeft / pager.clientWidth)), 80);
}, { passive: true });
addEventListener('resize', () => {
  measureHeader();
  pager.scrollLeft = state.index * pager.clientWidth;
  updateIndicator();
});
addEventListener('keydown', (e) => {
  if ($('#reader').classList.contains('open') || $('#sheet').classList.contains('open')) {
    if (e.key === 'Escape') history.back();
    return;
  }
  if (e.target.matches('input, textarea')) return;
  if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
  e.preventDefault(); // the tab bar would otherwise scroll on its own as well
  goTo(state.index + (e.key === 'ArrowRight' ? 1 : -1));
});

/* --------------------------- pull to refresh --------------------------- */
function attachPullToRefresh(page, catId) {
  const ptr = $('.ptr', page);
  let y0 = 0, x0 = 0, dy = 0, active = false, decided = false;
  page.addEventListener('touchstart', (e) => {
    if (page.scrollTop > 0) return;
    active = true; decided = false; dy = 0;
    y0 = e.touches[0].clientY; x0 = e.touches[0].clientX;
  }, { passive: true });
  page.addEventListener('touchmove', (e) => {
    if (!active) return;
    const ddy = e.touches[0].clientY - y0, ddx = e.touches[0].clientX - x0;
    if (!decided) {
      if (Math.abs(ddx) < 8 && Math.abs(ddy) < 8) return;
      decided = true;
      if (Math.abs(ddx) > Math.abs(ddy) || ddy < 0) { active = false; return; }
    }
    dy = Math.max(0, ddy) * 0.5;
    const d = Math.min(dy, 90);
    ptr.style.transition = 'none';
    ptr.style.opacity = Math.min(1, d / 60);
    ptr.style.transform = `translateY(${d}px) rotate(${d * 4}deg)`;
  }, { passive: true });
  page.addEventListener('touchend', () => {
    if (!active) return;
    active = false;
    ptr.style.transition = 'transform .3s, opacity .3s';
    if (dy > 60) {
      ptr.classList.add('go');
      ptr.style.transform = 'translateY(60px)';
      loadCategory(catId, true).finally(() => {
        ptr.classList.remove('go');
        ptr.style.opacity = 0; ptr.style.transform = 'translateY(0)';
      });
    } else {
      ptr.style.opacity = 0; ptr.style.transform = 'translateY(0)';
    }
  });
}

/* --------------------------- loading & render --------------------------- */
async function loadCategory(catId, refresh = false) {
  const s = (state.cats[catId] ||= { items: null, errors: [], loading: false, time: 0 });
  if (s.loading) return s.loading;
  if (!refresh && s.items && Date.now() - s.time < 5 * 60 * 1000) return;
  const run = (async () => {
    try {
      const data = await api(`/api/category?id=${encodeURIComponent(catId)}${refresh ? '&refresh=1' : ''}`);
      s.items = data.items; s.errors = data.errors; s.time = Date.now();
      for (const it of data.items) if (it.tr) { state.tr.set(it.title, it.tr.title); state.tr.set(it.summary, it.tr.summary); }
      renderPage(catId);
      translateCategory(catId);
    } catch (e) {
      if (!s.items) { s.items = []; s.errors = [{ title: 'Network', error: e.message }]; renderPage(catId); }
      toast(`Couldn't load: ${e.message}`);
    } finally {
      s.loading = false;
    }
  })();
  s.loading = run;
  if (!s.items) renderPage(catId);
  return run;
}

/* ---------------------------- time window ---------------------------- */
// The server only keeps the last 24h; the filter narrows that to 5h.
state.hours = Number(localStorage.getItem('hours')) === 5 ? 5 : 24;
const inWindow = (items) => (state.hours ? items.filter((it) => it.date && it.date >= Date.now() - state.hours * 3600e3) : items);
function syncRange() {
  document.querySelectorAll('#range button').forEach((b) => b.classList.toggle('on', Number(b.dataset.h) === state.hours));
}
function setHours(h) {
  state.hours = h;
  localStorage.setItem('hours', h);
  syncRange();
  for (const p of pages) {
    renderPage(p.dataset.cat);
    p.scrollTop = 0;
    translateCategory(p.dataset.cat);
  }
}
$('#range').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-h]');
  if (b) setHours(Number(b.dataset.h));
});
syncRange();

const wantsTr = (item) => !!feedById(item.feedId)?.translate && state.config.translation?.enabled;
const shown = (text, item) => (wantsTr(item) && state.tr.get(text)) || text;

function cardHtml(item, i, hero) {
  const feed = feedById(item.feedId);
  const title = shown(item.title, item), summary = shown(item.summary, item);
  const translated = wantsTr(item) && state.tr.has(item.title);
  const badge = translated ? `<span class="badge">${GLOBE}EN</span>` : '';
  const meta = `<div class="meta">${favicon(feed, item)}<span class="src">${esc(feed?.title || '')}</span><span class="dot"></span><time>${ago(item.date)}</time>${badge}</div>`;
  const cls = `card${readSet.has(item.id) ? ' read' : ''}${isSeen(item.id) ? ' seen' : ''}`;
  const img = item.image ? esc(item.image) : '';
  if (hero && img) {
    return `<article class="${cls} hero" data-id="${item.id}" style="--i:${i}">
      <div class="hero-img"><img src="${img}" alt="" referrerpolicy="no-referrer" onerror="this.closest('.hero').classList.remove('hero');this.parentElement.remove()"></div>
      <div class="below">${meta}<h3 class="t" dir="auto">${esc(title)}</h3>${summary ? `<p class="s" dir="auto">${esc(summary)}</p>` : ''}${reactHtml(item.id)}</div>
    </article>`;
  }
  return `<article class="${cls}" data-id="${item.id}" style="--i:${Math.min(i, 12)}">
    <div class="card-body">${meta}<h3 class="t" dir="auto">${esc(title)}</h3>${summary ? `<p class="s" dir="auto">${esc(summary)}</p>` : ''}${reactHtml(item.id)}</div>
    ${img ? `<img class="thumb" src="${img}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.remove()">` : ''}
  </article>`;
}

function dayLabel(ts) {
  if (!ts) return 'Earlier';
  const d = new Date(ts), now = new Date();
  const days = Math.floor((new Date(now.toDateString()) - new Date(d.toDateString())) / 86400000);
  if (days <= 0) return 'Today';
  if (days === 1) return 'Yesterday';
  if (days < 7) return d.toLocaleDateString(undefined, { weekday: 'long' });
  return d.toLocaleDateString(undefined, { month: 'long', day: 'numeric' });
}

function renderPage(catId) {
  const page = pages.find((p) => p.dataset.cat === catId) || pager.querySelector(`[data-cat="${CSS.escape(catId)}"]`);
  if (!page) return;
  const inner = $('.page-inner', page);
  const s = state.cats[catId];
  if (!s || !s.items) {
    inner.innerHTML = `<div class="skel big"><div class="bx"></div><div class="lines"><div class="ln" style="width:40%"></div><div class="ln"></div><div class="ln" style="width:70%"></div></div></div>` +
      Array.from({ length: 5 }, () => `<div class="skel"><div class="lines"><div class="ln" style="width:35%"></div><div class="ln"></div><div class="ln" style="width:80%"></div></div><div class="bx"></div></div>`).join('');
    return;
  }
  const errs = s.errors?.length ? `<div class="errors">Couldn't reach: ${s.errors.map((e) => esc(e.title)).join(', ')}</div>` : '';
  inner.querySelectorAll('.card').forEach((c) => seenObserver.unobserve(c));
  if (!s.items.length) {
    inner.innerHTML = `<div class="empty"><div class="big">🌙</div>Nothing here yet.<br>Pull down to refresh.</div>${errs}`;
    return;
  }
  const windowed = inWindow(s.items);
  const items = state.seenMode === 'hide' ? windowed.filter((it) => !isSeen(it.id)) : windowed;
  if (windowed.length && !items.length) {
    inner.innerHTML = `<div class="empty"><div class="big">✓</div>You're all caught up.<br>
      <button class="btn" data-seen-mode="dim">Show ${windowed.length} seen article${windowed.length > 1 ? 's' : ''}</button></div>${errs}`;
    return;
  }
  if (!items.length) {
    inner.innerHTML = `<div class="empty"><div class="big">🌙</div>Nothing new in the last ${state.hours} hours.<br>
      ${state.hours === 5 ? '<button class="btn" data-hours="24">Show last 24 hours</button>' : 'Pull down to refresh.'}</div>${errs}`;
    return;
  }
  let html = '', last = '';
  items.forEach((it, i) => {
    const label = dayLabel(it.date);
    if (i > 0 && label !== last) html += `<div class="section-label">${esc(label)}</div>`;
    last = label;
    html += cardHtml(it, i, i === 0);
  });
  inner.innerHTML = html + errs;
  inner.querySelectorAll('.card:not(.seen)').forEach((c) => seenObserver.observe(c));
}

/* ------------------------------ seen tracking ------------------------------ */
// A card counts as seen once ≥60% of it has been on screen (below the header) for ~1s.
// The dim/hide styling applies on the next render, so nothing shifts under your finger.
const seenTimers = new Map();
const seenObserver = new IntersectionObserver((entries) => {
  for (const e of entries) {
    const id = e.target.dataset.id;
    if (e.intersectionRatio >= 0.6) {
      if (!seenTimers.has(id)) {
        seenTimers.set(id, setTimeout(() => {
          seenTimers.delete(id);
          seenSet.add(id); saveSeen(); queueSync('seen', id);
          seenObserver.unobserve(e.target);
        }, 1000));
      }
    } else {
      clearTimeout(seenTimers.get(id));
      seenTimers.delete(id);
    }
  }
}, { threshold: [0, 0.6], rootMargin: '-110px 0px 0px 0px' });

const SEEN_MODES = {
  dim: { next: 'hide', label: 'Seen articles are dimmed', icon: '<svg viewBox="0 0 24 24"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><path d="M12 9a3 3 0 0 0 0 6z" fill="currentColor"/><circle cx="12" cy="12" r="3"/></svg>' },
  hide: { next: 'show', label: 'Seen articles are hidden', icon: '<svg viewBox="0 0 24 24"><path d="M3 3l18 18"/><path d="M10.6 5.1A10.4 10.4 0 0 1 12 5c6.4 0 10 7 10 7a17 17 0 0 1-3.2 4M6.6 6.6A17.6 17.6 0 0 0 2 12s3.6 7 10 7a9.7 9.7 0 0 0 5.4-1.6"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/></svg>' },
  show: { next: 'dim', label: 'Seen articles are shown normally', icon: '<svg viewBox="0 0 24 24"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>' },
};
function syncSeenBtn() {
  const b = $('#seenBtn');
  b.innerHTML = SEEN_MODES[state.seenMode].icon;
  b.setAttribute('aria-label', SEEN_MODES[state.seenMode].label);
  b.title = SEEN_MODES[state.seenMode].label;
  b.classList.toggle('on', state.seenMode !== 'show');
}
function setSeenMode(mode, announce = true) {
  state.seenMode = mode;
  localStorage.setItem('seenMode', mode);
  document.body.dataset.seen = mode;
  syncSeenBtn();
  for (const p of pages) renderPage(p.dataset.cat); // re-render applies everything seen so far
  if (announce) toast(SEEN_MODES[mode].label);
}
$('#seenBtn').onclick = () => setSeenMode(SEEN_MODES[state.seenMode].next);
syncSeenBtn();

async function translateCategory(catId) {
  const s = state.cats[catId];
  if (!s?.items || !state.config.translation?.enabled || state.translating.has(catId)) return;
  const items = inWindow(s.items).filter((it) => wantsTr(it) && (!state.tr.has(it.title) || !state.tr.has(it.summary)));
  if (!items.length) return;
  const texts = [...new Set(items.flatMap((it) => [it.title, it.summary]).filter((t) => t && !state.tr.has(t)))];
  if (!texts.length) return;
  state.translating.add(catId);
  // Swap text in place as each batch arrives, keeping scroll position and images.
  const page = pages.find((p) => p.dataset.cat === catId);
  const updateCards = () => {
    for (const it of items) {
      if (!state.tr.has(it.title) || (it.summary && !state.tr.has(it.summary))) continue;
      const card = page?.querySelector(`[data-id="${it.id}"]`);
      if (!card || $('.badge', card)) continue;
      const t = $('.t', card), sm = $('.s', card);
      if (t) { t.textContent = shown(it.title, it); t.classList.add('swap'); }
      if (sm) { sm.textContent = shown(it.summary, it); sm.classList.add('swap'); }
      $('.meta', card).insertAdjacentHTML('beforeend', `<span class="badge">${GLOBE}EN</span>`);
    }
  };
  try {
    // Visible-first order: the list is newest-first, so earlier texts are the ones on screen.
    await translate(texts, false, (part, res) => {
      part.forEach((t, i) => state.tr.set(t, res[i]));
      updateCards();
    });
  } catch (e) {
    toast(`Translation failed: ${e.message}`);
  } finally {
    state.translating.delete(catId);
  }
}

pager.addEventListener('click', (e) => {
  const rb = e.target.closest('.react button');
  if (rb) return toggleReaction(findItem(rb.closest('.react').dataset.id), rb.dataset.r);
  const widen = e.target.closest('[data-hours]');
  if (widen) return setHours(Number(widen.dataset.hours));
  const seenMode = e.target.closest('[data-seen-mode]');
  if (seenMode) return setSeenMode(seenMode.dataset.seenMode);
  const card = e.target.closest('.card');
  if (!card) return;
  const catId = card.closest('.page').dataset.cat;
  const item = state.cats[catId]?.items?.find((it) => it.id === card.dataset.id);
  if (item) openReader(item, card);
});

/* ------------------------------ reader ------------------------------ */
const reader = $('#reader');
let current = null;

function openReader(item, card) {
  current = { item, mode: wantsTr(item) ? 'en' : 'orig', translated: null };
  readSet.add(item.id); saveRead(); queueSync('read', item.id);
  card?.classList.add('read');
  $('#openBtn').href = item.link || '#';
  $('#readerScroll').scrollTop = 0;
  renderArticle();
  reader.classList.add('open'); reader.setAttribute('aria-hidden', 'false');
  history.pushState({ overlay: 'reader' }, '');
  if (current.mode === 'en') translateArticle();
}
function closeReader() {
  reader.classList.remove('open'); reader.setAttribute('aria-hidden', 'true');
  current = null;
}

function renderArticle() {
  const { item, mode } = current;
  const feed = feedById(item.feedId);
  const en = mode === 'en';
  const canTr = state.config.translation?.enabled;
  const seg = $('#langSeg');
  seg.hidden = !canTr;
  seg.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.mode === mode));

  const title = en ? state.tr.get(item.title) || current.translatedTitle || item.title : item.title;
  const date = item.date ? new Date(item.date).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
  const art = $('#article');
  art.innerHTML = `
    ${item.image ? `<img class="a-hero" src="${esc(item.image)}" alt="" referrerpolicy="no-referrer" onerror="this.remove()">` : ''}
    <div class="a-head">
      <div class="a-meta">${favicon(feed, item)}<span class="src">${esc(feed?.title || '')}</span><span class="when">${esc(date)}</span></div>
      <h2 class="a-title" dir="auto">${esc(title)}</h2>
      ${item.author ? `<div class="a-byline">By ${esc(item.author)}</div>` : ''}
      ${reactHtml(item.id)}
    </div>
    ${en && !current.translated ? `<div class="a-note busy">${SPIN}Translating to English…</div>` : ''}
    ${en && current.translated ? `<div class="a-note">${GLOBE}Machine-translated to English</div>` : ''}
    <div class="prose" dir="auto"></div>
    ${item.link ? `<a class="read-original" href="${esc(item.link)}" target="_blank" rel="noopener">Read full article <svg viewBox="0 0 24 24"><path d="M5 12h14M13 6l6 6-6 6"/></svg></a>` : ''}`;
  const body = en && current.translated ? current.translated : sanitize(item.content || item.summary, item.link, item.image);
  $('.prose', art).appendChild(body.cloneNode ? body.cloneNode(true) : body);
}

const BLOCKS = 'p, li, h1, h2, h3, h4, h5, h6, blockquote, figcaption, td, th, dt, dd';
async function translateArticle() {
  const ctx = current;
  if (!ctx || ctx.translated || ctx.busy) return;
  ctx.busy = true;
  try {
    const wrap = document.createElement('div');
    wrap.appendChild(sanitize(ctx.item.content || ctx.item.summary, ctx.item.link, ctx.item.image));
    let blocks = [...wrap.querySelectorAll(BLOCKS)].filter((el) => !el.querySelector(BLOCKS) && el.textContent.trim());
    if (!blocks.length && wrap.textContent.trim()) blocks = [wrap];
    blocks = blocks.slice(0, 160);
    const [titleOut, ...bodyOut] = await Promise.all([
      state.tr.get(ctx.item.title) ? Promise.resolve([state.tr.get(ctx.item.title)]) : translate([ctx.item.title]),
      blocks.length ? translate(blocks.map((b) => b.innerHTML), true) : Promise.resolve([]),
    ]).then(([t, b]) => [t[0], ...b]);
    state.tr.set(ctx.item.title, titleOut);
    blocks.forEach((b, i) => { b.replaceChildren(sanitize(bodyOut[i] ?? b.innerHTML, ctx.item.link, ctx.item.image)); });
    const frag = document.createDocumentFragment();
    while (wrap.firstChild) frag.appendChild(wrap.firstChild);
    ctx.translated = frag;
    if (current === ctx && ctx.mode === 'en') renderArticle();
  } catch (e) {
    toast(`Translation failed: ${e.message}`);
    if (current === ctx) { ctx.mode = 'orig'; renderArticle(); }
  } finally {
    ctx.busy = false;
  }
}

$('#article').addEventListener('click', (e) => {
  const rb = e.target.closest('.react button');
  if (rb && current) toggleReaction(current.item, rb.dataset.r);
});

$('#langSeg').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b || !current || current.mode === b.dataset.mode) return;
  current.mode = b.dataset.mode;
  renderArticle();
  if (current.mode === 'en') translateArticle();
});
$('#readerClose').onclick = () => history.back();
$('#shareBtn').onclick = async () => {
  if (!current) return;
  const { item } = current;
  const title = current.mode === 'en' ? state.tr.get(item.title) || item.title : item.title;
  try {
    if (navigator.share) await navigator.share({ title, url: item.link });
    else { await navigator.clipboard.writeText(item.link); toast('Link copied'); }
  } catch {}
};

// Swipe down from the top of the article to close.
(() => {
  const sc = $('#readerScroll');
  let y0 = 0, dy = 0, on = false;
  sc.addEventListener('touchstart', (e) => { on = sc.scrollTop <= 0; y0 = e.touches[0].clientY; dy = 0; }, { passive: true });
  sc.addEventListener('touchmove', (e) => {
    if (!on) return;
    dy = e.touches[0].clientY - y0;
    if (dy <= 0) { on = false; reader.style.transform = ''; return; }
    reader.style.transition = 'none';
    reader.style.transform = `translateY(${dy * 0.6}px)`;
  }, { passive: true });
  sc.addEventListener('touchend', () => {
    reader.style.transition = ''; reader.style.transform = '';
    if (on && dy > 140) history.back();
    on = false;
  });
})();

/* ------------------------------ sources sheet ------------------------------ */
const sheet = $('#sheet'), scrim = $('#scrim');
let draft = null;

function openSheet() {
  draft = structuredClone(state.config.categories);
  renderSheet();
  sheet.classList.add('open'); scrim.classList.add('open'); sheet.setAttribute('aria-hidden', 'false');
  history.pushState({ overlay: 'sheet' }, '');
}
function closeSheet() {
  sheet.classList.remove('open'); scrim.classList.remove('open'); sheet.setAttribute('aria-hidden', 'true');
  if (draft) commitDraft();
}

const ICON = {
  up: '<svg viewBox="0 0 24 24"><path d="M6 15l6-6 6 6"/></svg>',
  down: '<svg viewBox="0 0 24 24"><path d="M6 9l6 6 6-6"/></svg>',
  trash: '<svg viewBox="0 0 24 24"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3"/></svg>',
};

function renderSheet() {
  const trOn = state.config.translation?.enabled;
  const body = $('#sheetBody');
  body.innerHTML = `
    ${trOn ? `<div class="hint">Toggle <b>EN</b> on a source to translate it to English (using ${esc(state.config.translation.model)}). Translations are cached.</div>`
           : `<div class="hint">Translation is off — add <code>OPENAI_API_KEY=…</code> to .env and restart the server.</div>`}
    <form class="form" id="addForm">
      <h3>Add a source</h3>
      <input class="field" name="url" type="url" placeholder="https://example.com/feed.xml" required inputmode="url" autocomplete="off">
      <input class="field" name="cat" list="catList" placeholder="Category" required autocomplete="off">
      <datalist id="catList">${draft.map((c) => `<option value="${esc(c.name)}">`).join('')}</datalist>
      <button class="btn" type="submit">Add source</button>
    </form>
    ${draft.map((c, ci) => `
      <div class="group" data-ci="${ci}">
        <div class="group-head">
          <input value="${esc(c.name)}" data-act="rename" aria-label="Category name">
          <button class="mini" data-act="up" aria-label="Move up" ${ci === 0 ? 'disabled style="opacity:.3"' : ''}>${ICON.up}</button>
          <button class="mini" data-act="down" aria-label="Move down" ${ci === draft.length - 1 ? 'disabled style="opacity:.3"' : ''}>${ICON.down}</button>
          <button class="mini" data-act="delcat" aria-label="Delete category">${ICON.trash}</button>
        </div>
        ${c.feeds.map((f, fi) => `
          <div class="row" data-fi="${fi}">
            ${favicon(f)}
            <div class="info"><div class="name">${esc(f.title)}</div><div class="host">${esc(hostOf(f.url))}</div></div>
            ${trOn ? `<label class="tr-toggle"><span class="switch"><input type="checkbox" data-act="tr" ${f.translate ? 'checked' : ''}><span></span></span>EN</label>` : ''}
            <button class="mini" data-act="delfeed" aria-label="Remove">${ICON.trash}</button>
          </div>`).join('')}
      </div>`).join('')}
    <div class="btn-row">
      <label class="btn ghost">Import OPML<input type="file" accept=".opml,.xml,text/xml" id="opmlFile" hidden></label>
      <a class="btn ghost" href="/api/opml" download id="exportBtn">Export OPML</a>
    </div>
    ${state.config.auth ? '<button class="btn ghost" id="logoutBtn" style="width:100%;margin-top:10px">Log out</button>' : ''}
    <div class="hint" style="padding-top:10px">${trOn ? 'Import files each new feed into the best-matching category above, using AI. ' : ''}The uploaded file isn't kept. Export downloads your current sources as an OPML file.</div>`;
}

$('#sheetBody').addEventListener('click', async (e) => {
  if (e.target.closest('#logoutBtn')) {
    await fetch('/api/logout', { method: 'POST' });
    location.reload();
    return;
  }
  if (e.target.closest('#exportBtn') && draft && JSON.stringify(draft) !== JSON.stringify(state.config.categories)) {
    e.preventDefault(); // save pending edits first so the export includes them
    await commitDraft();
    draft = structuredClone(state.config.categories);
    location.href = '/api/opml';
    return;
  }
  const btn = e.target.closest('button[data-act]');
  if (!btn) return;
  const ci = Number(btn.closest('[data-ci]').dataset.ci);
  const act = btn.dataset.act;
  if (act === 'up' && ci > 0) [draft[ci - 1], draft[ci]] = [draft[ci], draft[ci - 1]];
  else if (act === 'down' && ci < draft.length - 1) [draft[ci + 1], draft[ci]] = [draft[ci], draft[ci + 1]];
  else if (act === 'delcat') { if (!confirm(`Delete “${draft[ci].name}” and its ${draft[ci].feeds.length} sources?`)) return; draft.splice(ci, 1); }
  else if (act === 'delfeed') draft[ci].feeds.splice(Number(btn.closest('[data-fi]').dataset.fi), 1);
  else return;
  renderSheet();
});
$('#sheetBody').addEventListener('change', async (e) => {
  const el = e.target;
  if (el.id === 'opmlFile' && el.files[0]) {
    const label = el.closest('label');
    const file = el.files[0];
    el.value = ''; // allow re-selecting the same file
    label.firstChild.textContent = state.config.translation?.enabled ? 'Sorting with AI…' : 'Importing…';
    label.style.pointerEvents = 'none';
    try {
      await commitDraft();
      const { categories, summary } = await api('/api/import-opml', { method: 'POST', body: await file.text() });
      state.config = { ...state.config, categories };
      draft = structuredClone(categories);
      state.cats = {};
      buildShell(); renderSheet();
      const n = summary.added.length;
      const perCat = Object.entries(summary.added.reduce((m, a) => ((m[a.category] = (m[a.category] || 0) + 1), m), {}))
        .map(([c, k]) => `${k} → ${c}`).join(', ');
      toast(n ? `Added ${n} source${n > 1 ? 's' : ''}: ${perCat}${summary.skipped ? ` (${summary.skipped} already there)` : ''}`
              : `Nothing new — all ${summary.skipped} sources are already there`);
    } catch (err) {
      toast(err.message);
      renderSheet();
    }
    return;
  }
  const ci = Number(el.closest('[data-ci]')?.dataset.ci);
  if (el.dataset.act === 'rename') draft[ci].name = el.value.trim() || draft[ci].name;
  if (el.dataset.act === 'tr') draft[ci].feeds[Number(el.closest('[data-fi]').dataset.fi)].translate = el.checked;
});
$('#sheetBody').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.target, btn = $('button', form);
  const url = form.url.value.trim(), catName = form.cat.value.trim();
  btn.disabled = true; btn.textContent = 'Checking feed…';
  try {
    const info = await api(`/api/probe?url=${encodeURIComponent(url)}`);
    let cat = draft.find((c) => c.name.toLowerCase() === catName.toLowerCase());
    if (!cat) draft.push((cat = { id: `${catName.toLowerCase().replace(/[^\w]+/g, '-')}-${Date.now().toString(36)}`, name: catName, feeds: [] }));
    if (cat.feeds.some((f) => f.url === url)) throw new Error('Already in this category');
    const lang = (info.language || '').toLowerCase();
    cat.feeds.push({ title: info.title || hostOf(url), url, translate: !!lang && !(state.config.translation?.native || ['en']).some((n) => lang === n || lang.startsWith(n + '-')) });
    renderSheet();
    toast(`Added ${info.title || url}`);
  } catch (err) {
    toast(err.message);
    btn.disabled = false; btn.textContent = 'Add source';
  }
});

async function commitDraft() {
  const next = draft; draft = null;
  if (JSON.stringify(next) === JSON.stringify(state.config.categories)) return;
  const before = Object.fromEntries(state.config.categories.map((c) => [c.id, JSON.stringify(c.feeds)]));
  const currentId = state.config.categories[state.index]?.id;
  try {
    const saved = await api('/api/config', { method: 'PUT', body: JSON.stringify({ categories: next }) });
    state.config = { ...state.config, ...saved };
    for (const c of saved.categories) if (before[c.id] !== JSON.stringify(c.feeds)) delete state.cats[c.id];
    const ni = saved.categories.findIndex((c) => c.id === currentId);
    state.index = ni >= 0 ? ni : 0;
    buildShell();
  } catch (e) { toast(`Save failed: ${e.message}`); }
}

$('#settingsBtn').onclick = openSheet;
$('#sheetDone').onclick = () => history.back();
scrim.onclick = () => history.back();
$('#refreshBtn').onclick = async () => {
  const cat = state.config.categories[state.index];
  if (!cat) return;
  const b = $('#refreshBtn'); b.classList.add('spin');
  await loadCategory(cat.id, true);
  b.classList.remove('spin');
};

// Back button / gesture closes overlays.
addEventListener('popstate', () => {
  if (reader.classList.contains('open')) closeReader();
  else if (sheet.classList.contains('open')) closeSheet();
});

/* ------------------------------ boot ------------------------------ */
// Long date on wide screens, short on phones ("Mon, Dec 14") so it doesn't crowd the header controls.
const narrow = matchMedia('(max-width: 520px)');
const showDate = () => {
  $('#today').textContent = new Date().toLocaleDateString(undefined, narrow.matches
    ? { weekday: 'short', month: 'short', day: 'numeric' }
    : { weekday: 'long', month: 'long', day: 'numeric' });
};
showDate();
narrow.addEventListener('change', () => { showDate(); measureHeader(); });
(async () => {
  try {
    state.config = await api('/api/config');
    await Promise.all([pullState(), loadReactions()]); // before first render: other devices' seen/read + reactions
    buildShell();
  } catch (e) {
    if (!$('#login')) pager.innerHTML = `<section class="page"><div class="empty"><div class="big">⚠️</div>Can't reach the server.<br>${esc(e.message)}</div></section>`;
  }
})();
setInterval(() => { // keep relative times fresh
  document.querySelectorAll('.card time').forEach((t) => {
    const id = t.closest('.card').dataset.id;
    for (const s of Object.values(state.cats)) { const it = s.items?.find((x) => x.id === id); if (it) { t.textContent = ago(it.date); break; } }
  });
}, 60000);
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
