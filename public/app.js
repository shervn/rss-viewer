// HouRSS — mobile-first RSS client. Sections are horizontal pages (swipe to switch); the server puts every
// article of the last 24h into one of them (the nearest by embedding). Each account has its own sources,
// sections and seen/read state.
const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const state = {
  config: null,
  index: Number(localStorage.getItem('catIndex') || 0),
  items: null,         // the articles loaded so far (no bodies), each with .section: the newest page of every
                       // section, plus older pages fetched as you scroll
  more: {},            // section id -> true while the server has older articles for it
  errors: [],
  pending: 0,          // articles the server hasn't sorted/translated yet
  loading: null,
  time: 0,
  bodies: new Map(),   // article id -> body HTML, fetched on open
  tr: new Map(),       // original headline -> English (for headlines translated on open)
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
// What the list styles (dims/hides) as seen. It's a snapshot, taken when the app opens, when you switch to another
// section and when the seen mode changes: never while you're in a section, so cards don't dim or vanish under you.
let shownSeen = new Set();
const snapshotSeen = () => { shownSeen = new Set([...seenSet, ...readSet]); };
state.seenMode = ['show', 'dim', 'hide'].includes(localStorage.getItem('seenMode')) ? localStorage.getItem('seenMode') : 'dim';
document.body.dataset.seen = state.seenMode;

const pager = $('#pager'), tabs = $('#tabs'), indicator = $('#indicator');
let pages = [], tabEls = [];

/* ------------------------- last session, for an instant start ------------------------- */
const cache = {
  get(k) { try { return JSON.parse(localStorage.getItem(`cache:${k}`)); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(`cache:${k}`, JSON.stringify(v)); } catch {} }, // may be full: then just no cache
  clear() { try { ['config', 'articles'].forEach((k) => localStorage.removeItem(`cache:${k}`)); } catch {} },
};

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
    return [...server];
  } catch { return []; }
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') pushState(true); // flush before the app is backgrounded
  else if (state.config) {
    pullState();                                               // pick up what other devices saw
    if (Date.now() - state.time > 5 * 60e3) loadFresh();       // and the news since you left
  }
});

function findItem(id) {
  if (current?.item.id === id) return current.item;
  return state.items?.find((x) => x.id === id);
}
/* ------------------------------ login ------------------------------ */
// Sign in, create an account, confirm it with the emailed code, or reset a forgotten password.
// Google goes through /auth/google (a full-page redirect to Google and back).
const GOOGLE_ICON = '<svg class="g-logo" viewBox="0 0 48 48" aria-hidden="true"><path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/><path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/><path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/><path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/></svg>';
let authInfo = null;
const LOGIN_MODES = {
  signin: { title: 'Sign in to start', fields: ['email', 'password'], submit: 'Sign in', url: '/api/auth/login' },
  signup: { title: 'Create an account', fields: ['email', 'newpassword'], submit: 'Create account', url: '/api/auth/signup' },
  confirm: { title: 'Check your email', fields: ['email', 'code'], submit: 'Confirm', url: '/api/auth/confirm', note: 'We sent you a code. Enter it to finish.' },
  forgot: { title: 'Reset your password', fields: ['email'], submit: 'Send code', url: '/api/auth/forgot' },
  reset: { title: 'Choose a new password', fields: ['email', 'code', 'newpassword'], submit: 'Set password', url: '/api/auth/reset', note: 'We sent you a code.' },
};
const FIELD = {
  email: (v) => `<input class="field" type="email" name="email" placeholder="Email" autocomplete="username" value="${esc(v)}" required>`,
  password: () => '<input class="field" type="password" name="password" placeholder="Password" autocomplete="current-password" required>',
  newpassword: () => '<input class="field" type="password" name="password" placeholder="Password (8+ characters, Aa1)" autocomplete="new-password" minlength="8" required>',
  code: () => '<input class="field" name="code" placeholder="Code" inputmode="numeric" autocomplete="one-time-code" required>',
};
// Signed out: the landing page (what HouRSS is, why, how) with the sign-in card in the hero.
const WORDMARK = '<span class="wordmark">hourss</span>';
const WHY = [
  ['It ends', 'Only the last 24 hours, nothing older. No infinite scroll: read what is there, and you are done for the day.'],
  ['Your topics, not a feed algorithm', 'You name a few sections, like <i>Iran</i>, <i>AI research</i> or <i>Munich</i>. Every article lands in the one it fits best, whichever outlet wrote it.'],
  ['Every language', 'Follow sources in Persian, German or anything else, and read each one in the language you choose, with the original one tap away.'],
  ['The open web', 'Plain RSS: any site with a feed, your own list, OPML in and out. No ads, no tracking, no engagement tricks.'],
  ['Calm by design', 'Unlike other readers and every social feed, HouRSS is simple on purpose: no recommendations, streaks, notifications or unread counters. It is built to make reading the news as little engaging as possible: you come, you read, you leave.'],
  ['Private', 'Your sources, sections and reading are yours. Nobody browses them, nothing is sold or shared, and there are no ads. Data stays in the EU; download it or delete your account any time.'],
];
const HOW = [
  ['Add your sources', 'Paste a site or feed link, import an OPML file from another reader, or tap from a list of good suggestions.'],
  ['Sort it your way', 'Make whatever sections you want: by topic, place or anything else, like <i>Iran</i>, <i>AI research</i> or <i>Munich events</i>. A name and a few words each is enough; HouRSS files every article into the one it fits.'],
  ['HouRSS reads every hour', 'Every hour it fetches all sources, files new articles into your sections and translates what you asked for, so it is ready when you open it.'],
];
function landingHtml() {
  return `<div class="landing" id="login">
    <header class="l-top">
      <div class="l-brand">${$('.asterisk').outerHTML}${WORDMARK}</div>
      <a class="l-link" href="#how">How it works</a>
    </header>
    <section class="l-hero">
      <div class="l-pitch">
        <h1>The last 24 hours.<br>Then you're done.</h1>
        <p>An RSS reader that refreshes every hour, sorts every article into your own sections, translates what you can't read, and ends.</p>
        <ul class="l-points"><li>Your sources, your topics</li><li>Any source, in your language</li><li>No algorithm, no ads</li></ul>
      </div>
      <form class="l-card" id="authCard" novalidate></form>
    </section>
    <section class="l-section" id="why">
      <h2>Why HouRSS</h2>
      <div class="l-grid">${WHY.map(([t, d]) => `<div class="l-tile"><h3>${t}</h3><p>${d}</p></div>`).join('')}</div>
      <div class="l-rss">
        <div class="l-rss-mark">RSS</div>
        <div>
          <h3>RSS is the web's best-kept secret</h3>
          <p>Since 1999, almost every news site, blog, podcast and YouTube channel has published a feed: a simple list of
            its newest posts that anyone can read. No account with the publisher, no algorithm deciding what you see,
            no tracking, nothing to unfollow you. You subscribe to the source itself, and you get everything it publishes,
            in order. It's open, free and quietly everywhere, and HouRSS is just a calm way to read it.</p>
        </div>
      </div>
    </section>
    <section class="l-section" id="how">
      <h2>How it works</h2>
      <ol class="l-steps">${HOW.map(([t, d], i) => `<li><span class="l-num">${i + 1}</span><div><h3>${t}</h3><p>${d}</p></div></li>`).join('')}</ol>
      <a class="btn l-cta" href="#top" id="toTop">Start reading</a>
    </section>
    <footer class="foot">
      <p>${WORDMARK} · a reader you can finish</p>
      <p><a href="/privacy.html">Privacy</a> · <a href="https://github.com/shervn/rss-viewer" target="_blank" rel="noopener">Open source on GitHub</a> · © shervn</p>
      <p class="build"></p>
    </footer>
  </div>`;
}
async function showLogin(mode = 'signin', email = '', message = '') {
  authInfo ||= await fetch('/api/auth/info').then((r) => r.json()).catch(() => ({ google: false }));
  const m = LOGIN_MODES[mode];
  if (!$('#login')) {
    document.body.insertAdjacentHTML('beforeend', landingHtml());
    document.body.classList.add('signed-out');
    $('#toTop').onclick = (e) => { e.preventDefault(); $('#login').scrollTo({ top: 0, behavior: 'smooth' }); $('#authCard input')?.focus(); };
    $('.l-link').onclick = (e) => { e.preventDefault(); $('#how').scrollIntoView({ behavior: 'smooth' }); };
  }
  const form = $('#authCard');
  form.innerHTML = `
    <h2>${esc(m.title)}</h2>
    ${m.note ? `<div class="login-note">${esc(m.note)}</div>` : ''}
    ${mode === 'signin' && authInfo.google ? `<a class="btn ghost google" href="/auth/google">${GOOGLE_ICON}Continue with Google</a><div class="login-or"><span>or with email</span></div>` : ''}
    ${m.fields.map((f) => FIELD[f](email)).join('')}
    <button class="btn" type="submit">${esc(m.submit)}</button>
    <div class="login-err" aria-live="polite">${esc(message)}</div>
    <div class="login-links">
      ${mode === 'signin' ? '<button type="button" data-mode="signup">Create an account</button><button type="button" data-mode="forgot">Forgot password?</button>' : '<button type="button" data-mode="signin">Back to sign in</button>'}
      ${mode === 'confirm' ? '<button type="button" data-act="resend">Send the code again</button>' : ''}
    </div>`;
  const err = $('.login-err', form);
  if (mode !== 'signin' || message) (form.querySelector('input:not([value]), input[value=""]') || form.querySelector('input'))?.focus();
  form.onclick = async (e) => {
    const b = e.target.closest('button[type=button]');
    if (!b) return;
    if (b.dataset.mode) return showLogin(b.dataset.mode, form.email?.value || email);
    if (b.dataset.act === 'resend') {
      try { await post('/api/auth/resend', { email: form.email.value }); err.textContent = 'Sent. Check your inbox.'; } catch (ex) { err.textContent = ex.message; }
    }
  };
  form.onsubmit = async (e) => {
    e.preventDefault();
    if (!form.reportValidity()) return;
    const data = Object.fromEntries(new FormData(form));
    const btn = $('button[type=submit]', form);
    err.textContent = ''; btn.disabled = true;
    try {
      const out = await post(m.url, data);
      if (mode === 'signin') return afterLogin();
      if (mode === 'signup') return out.confirm ? showLogin('confirm', data.email) : showLogin('signin', data.email, 'Account created. Sign in.');
      if (mode === 'confirm') return showLogin('signin', data.email, 'Email confirmed. Sign in.');
      if (mode === 'forgot') return showLogin('reset', data.email);
      if (mode === 'reset') return showLogin('signin', data.email, 'Password changed. Sign in.');
    } catch (ex) {
      if (/confirm your email/i.test(ex.message)) return showLogin('confirm', data.email, ex.message);
      err.textContent = ex.message;
      btn.disabled = false;
    }
  };
}
async function post(url, body) {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}
const afterLogin = () => location.replace('/');

// This device's lists belong to whoever was signed in: start clean when someone else signs in, or on logout.
function forgetDevice() {
  cache.clear();
  ['read', 'seen', 'catIndex'].forEach((k) => localStorage.removeItem(k));
  readSet.clear(); seenSet.clear();
  if ('caches' in self) caches.keys().then((ks) => ks.forEach((k) => caches.delete(k))).catch(() => {});
}
function checkUser(config) {
  const id = config?.user?.id;
  if (!id) return;
  if (localStorage.getItem('uid') && localStorage.getItem('uid') !== id) forgetDevice();
  localStorage.setItem('uid', id);
}

// Translation goes out in small batches (a few in parallel) so every request finishes well inside
// API Gateway's 30 s limit; onBatch lets callers show results as soon as each batch lands.
const TR_BATCH = 40, TR_PARALLEL = 3;
async function translate(texts, html = false, to = 'en', onBatch) {
  const out = new Array(texts.length);
  const batches = [];
  for (let i = 0; i < texts.length; i += TR_BATCH) batches.push(i);
  let failure;
  await Promise.all(Array.from({ length: Math.min(TR_PARALLEL, batches.length) }, async () => {
    while (batches.length) {
      const start = batches.shift();
      const part = texts.slice(start, start + TR_BATCH);
      try {
        const { texts: res } = await api('/api/translate', { method: 'POST', body: JSON.stringify({ texts: part, html, to }) });
        res.forEach((t, j) => (out[start + j] = t));
        onBatch?.(part, res);
      } catch (e) { failure = e; }
    }
  }));
  if (failure && out.every((t) => t === undefined)) throw failure;
  return out.map((t, i) => t ?? texts[i]); // a failed batch falls back to the original text
}

/* ----------------------------- utilities ----------------------------- */
// Every link out to a source says it came from HouRSS (standard UTM tags; existing ones are kept).
function outLink(url) {
  try {
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol) || u.searchParams.has('utm_source')) return url;
    u.searchParams.set('utm_source', 'hourss.app');
    u.searchParams.set('utm_medium', 'rss');
    u.searchParams.set('utm_campaign', 'hourss');
    return u.href;
  } catch { return url; }
}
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
const feedById = (id) => state.config.feeds.find((f) => f.id === id);
// The pages: your sections (the AI puts every article into one of them), or one "All" page without sections or AI.
const views = () => (state.config.sections.length && state.config.translation?.enabled
  ? state.config.sections
  : [{ id: 'other', name: 'All' }]);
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
        if (/^(https?|mailto):/.test(href)) { el.href = href.startsWith('mailto:') ? href : outLink(href); el.target = '_blank'; el.rel = 'noopener noreferrer'; }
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
  const cats = views();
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
    p.innerHTML = `<div class="page-inner"></div>`;
    pager.appendChild(p);
    renderPage(c.id);
    return p;
  });
  if (!state.config.feeds.length) {
    tabEls.forEach((t) => t.remove()); tabEls = []; pages = [];
    pager.innerHTML = `<section class="page"><div class="welcome">
      <h2>Welcome to HouRSS</h2>
      <p>Two steps, and your news sorts itself every hour.</p>
      <div class="step"><span class="l-num">1</span><div><b>Add sources</b><span>Where your news comes from: newspapers, blogs, anything with a feed. Pick from suggestions or paste a link.</span></div></div>
      <div class="step"><span class="l-num">2</span><div><b>Choose sections</b><span>The pages you'll swipe between, like <i>World</i>, <i>Tech</i> or <i>Munich</i>. HouRSS puts every article in the right one.</span></div></div>
      <button class="btn" id="startBtn">Start with sources</button>
    </div></section>`;
    $('#startBtn').onclick = () => { openSheet('sources'); setTimeout(() => $('#suggested')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 350); };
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
  // The pill sits behind the tab text and blends between the two sections' pastels while swiping.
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
  const cat = views()[i];
  if (!cat || i === highlighted) return;
  const first = highlighted === -1;
  highlighted = i;
  const title = $('#catTitle');
  title.textContent = cat.name;
  if (!first && !reduceMotion.matches) title.animate([{ opacity: 0, transform: 'translateY(4px)' }, { opacity: 1, transform: 'none' }], { duration: 180, easing: 'ease-out' });
  document.title = `${cat.name} · HouRSS`;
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
  if (!views()[i]) return;
  highlight(i, force);
  restyleSeen(views()[i].id);
  if (Date.now() - state.time > 5 * 60e3) loadFresh(); // one request loads every section
}
// Arriving in a section: what you saw anywhere so far now counts as read here too.
function restyleSeen(catId) {
  snapshotSeen();
  const page = pages.find((p) => p.dataset.cat === catId);
  if (!page) return;
  if (state.seenMode === 'hide') { delete page.dataset.sig; renderPage(catId, true); return; } // read ones disappear
  page.querySelectorAll('.card').forEach((c) => c.classList.toggle('seen', shownSeen.has(c.dataset.id)));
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

/* --------------------------- loading & render --------------------------- */
// A response holds the newest page of every section. Older pages you already scrolled into are kept (they're
// older than anything on the new first page), so a background update never yanks the list away.
function mergeFirstPages(data) {
  const prev = state.items || [], prevMore = state.more || {};
  const oldest = new Map();
  for (const it of data.items) { const o = oldest.get(it.section); if (!o || olderItem(it, o)) oldest.set(it.section, it); }
  const ids = new Set(data.items.map((it) => it.id));
  const keep = prev.filter((it) => !ids.has(it.id) && oldest.has(it.section) && olderItem(it, oldest.get(it.section)));
  const kept = new Set(keep.map((it) => it.section));
  state.items = [...data.items, ...keep].sort((a, b) => b.date - a.date || (a.id < b.id ? 1 : -1));
  if (data.counts) state.counts = data.counts;
  state.more = Object.fromEntries(Object.keys({ ...data.more, ...prevMore }).map((k) => [k, kept.has(k) ? !!prevMore[k] : !!data.more?.[k]]));
}
const olderItem = (a, b) => a.date < b.date || (a.date === b.date && a.id < b.id);

// Next page of one section, when its end comes into view.
const loadingMore = new Set();
async function loadMore(section) {
  if (!state.more?.[section] || loadingMore.has(section)) return;
  const mine = (state.items || []).filter((it) => it.section === section);
  const last = mine[mine.length - 1];
  if (!last) return;
  loadingMore.add(section);
  try {
    const data = await api(`/api/articles?section=${encodeURIComponent(section)}&before=${last.date}&beforeId=${last.id}`);
    const ids = new Set(state.items.map((it) => it.id));
    state.items = [...state.items, ...data.items.filter((it) => !ids.has(it.id))];
    state.more = { ...state.more, [section]: !!data.more?.[section] };
  } catch (e) {
    toast(`Couldn't load more: ${e.message}`);
    state.more = { ...state.more, [section]: false };
  } finally {
    loadingMore.delete(section);
  }
  renderPage(section, true);
}
const moreObserver = new IntersectionObserver((entries) => {
  for (const e of entries) if (e.isIntersecting) loadMore(e.target.dataset.more);
}, { rootMargin: '800px 0px' });
// Plain = what the server has stored, with the sections from the last sort: instant, so the page opens at once.
// poll = fetch new articles and sort them (also the follow-ups while the server is still sorting): pages then
// only re-render if their articles changed, quietly. refresh = the same, but the server skips its feed cache.
async function loadAll(refresh = false, poll = false) {
  if (state.loading) return state.loading;
  if (refresh) { polls = 0; snapshotSeen(); }
  const live = refresh || poll;
  state.loading = (async () => {
    try {
      const data = await api(`/api/articles${refresh ? '?refresh=1' : poll ? '?sort=1' : ''}`);
      mergeFirstPages(data);
      state.pending = data.pending; state.sortError = data.sortError; state.late = data.late || 0; state.time = Date.now();
      if (live) state.errors = data.errors; // a stored answer doesn't know which sources failed
      if (refresh) pages.forEach((p) => delete p.dataset.sig); // full re-render applies seen/read styling
      $('#settingsBtn').classList.toggle('alert', state.errors.length > 0);
      renderAll(poll);
      if (live) cache.set('articles', data);
      schedulePoll();
    } catch (e) {
      if (!state.items) { state.items = []; state.errors = [{ title: 'Network', error: e.message }]; renderAll(); }
      toast(`Couldn't load: ${e.message}`);
    } finally {
      state.loading = null;
    }
  })();
  return state.loading;
}
// Fetch and sort what's new.
const loadFresh = () => loadAll(false, true);
// The server sorts new articles in time-boxed rounds; ask again until it's done.
let pollTimer, polls = 0;
function schedulePoll() {
  clearTimeout(pollTimer); pollTimer = 0;
  if (!state.pending && !state.late) { polls = 0; return; } // late = slow sources still loading on the server
  if (state.sortError && !state.late) return; // e.g. no OpenAI credit: don't keep hammering; coming back to the app retries
  if (++polls > 20) return;
  pollTimer = setTimeout(() => { pollTimer = 0; loadAll(false, true); }, 1500);
}
// quiet = an update while reading (a poll): no entrance animation, and the scroll position stays on the same card.
const renderAll = (quiet = false) => pages.forEach((p) => renderPage(p.dataset.cat, quiet));

// Each source is read in the language its reader chose (feed.to; '' = as published). Older configs: translate = English.
const feedTo = (f) => (f ? f.to ?? (f.translate ? 'en' : '') : '');
const targetOf = (item) => (state.config.translation?.enabled ? feedTo(feedById(item.feedId)) : '');
const wantsTr = (item) => !!targetOf(item);
// A language's name in that language ("Deutsch", "فارسی"), for menus and the reader toggle.
const langName = (code) => { try { return new Intl.DisplayNames([code], { type: 'language' }).of(code); } catch { return code; } };
const langCodes = () => Object.keys(state.config.translation?.languages || { en: 1 });
// The reader's preferred language: their first native language (NATIVE_LANGUAGES), used when a feed is in another one.
const preferredLang = () => (state.config.translation?.native || ['en'])[0];
// Translated sources show the English headline (done by the server) and no summary: summaries aren't translated.
const enTitle = (item) => (wantsTr(item) && (item.tr || state.tr.get(`${targetOf(item)}|${item.title}`))) || '';

function cardHtml(item, i, hero) {
  const feed = feedById(item.feedId);
  const title = enTitle(item) || item.title;
  const summary = wantsTr(item) ? '' : item.summary;
  const translated = !!enTitle(item);
  const badge = translated ? `<span class="badge">${GLOBE}${esc(targetOf(item).toUpperCase())}</span>` : '';
  const meta = `<div class="meta">${favicon(feed, item)}<span class="src">${esc(feed?.title || '')}</span><span class="dot"></span><time>${ago(item.date)}</time>${badge}</div>`;
  const cls = `card${readSet.has(item.id) ? ' read' : ''}${shownSeen.has(item.id) ? ' seen' : ''}`;
  const img = item.image ? esc(item.image) : '';
  if (hero && img) {
    return `<article class="${cls} hero" data-id="${item.id}" style="--i:${i}">
      <div class="hero-img"><img src="${img}" alt="" referrerpolicy="no-referrer" onerror="this.closest('.hero').classList.remove('hero');this.parentElement.remove()"></div>
      <div class="below">${meta}<h3 class="t" dir="auto">${esc(title)}</h3>${summary ? `<p class="s" dir="auto">${esc(summary)}</p>` : ''}</div>
    </article>`;
  }
  return `<article class="${cls}" data-id="${item.id}" style="--i:${Math.min(i, 12)}">
    <div class="card-body">${meta}<h3 class="t" dir="auto">${esc(title)}</h3>${summary ? `<p class="s" dir="auto">${esc(summary)}</p>` : ''}</div>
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

const FOOTER = `<footer class="foot">
  <p><b>HouRSS</b> is an RSS reader you can finish. It keeps only the last 24 hours, refreshes every hour, and files every article into a few sections of your own.
    No endless feed: once you've read what's here, you're done.</p>
  <p>© shervn · <a href="/privacy.html" target="_blank" rel="noopener">Privacy &amp; data</a> · <a href="https://github.com/shervn/rss-viewer" target="_blank" rel="noopener">Open source on GitHub</a> · MIT</p>
  <p class="build"></p>
</footer>`;
// The live site names the exact commit it runs, linked to its source, so anyone can check what the code does.
const buildHtml = (b) => (b ? `Running <a href="https://github.com/shervn/rss-viewer/tree/${b}" target="_blank" rel="noopener">${b.slice(0, 7)}</a>, built in public by <a href="https://github.com/shervn/rss-viewer/actions" target="_blank" rel="noopener">GitHub Actions</a>` : '');
const fillBuild = () => document.querySelectorAll('.foot .build').forEach((el) => { if (authInfo?.build && !el.innerHTML) el.innerHTML = buildHtml(authInfo.build); });
new MutationObserver(fillBuild).observe(document.body, { childList: true, subtree: true });

function statusHtml() {
  const n = state.pending, s = n > 1 ? 's' : '';
  return !n ? ''
    : state.sortError ? `<div class="errors">Couldn't sort ${n} new article${s}: ${esc(state.sortError)}. It will try again when you come back.</div>`
    : `<div class="sorting">${SPIN}${views().length > 1 ? 'Sorting' : 'Translating'} ${n} new article${s}…</div>`;
}

function renderPage(catId, quiet = false) {
  const page = pages.find((p) => p.dataset.cat === catId) || pager.querySelector(`[data-cat="${CSS.escape(catId)}"]`);
  if (!page) return;
  const inner = $('.page-inner', page);
  if (!state.items) {
    inner.innerHTML = `<div class="skel big"><div class="bx"></div><div class="lines"><div class="ln" style="width:40%"></div><div class="ln"></div><div class="ln" style="width:70%"></div></div></div>` +
      Array.from({ length: 5 }, () => `<div class="skel"><div class="lines"><div class="ln" style="width:35%"></div><div class="ln"></div><div class="ln" style="width:80%"></div></div><div class="bx"></div></div>`).join('');
    return;
  }
  const all = state.items.filter((it) => it.section === catId);
  // Re-render only when this page's articles changed, so polling doesn't disturb reading.
  // The "Sorting n articles…" line changes on every poll: it's updated in place.
  const sig = [state.seenMode, state.more?.[catId] ? 'm' : '', ...all.map((it) => it.id + (it.tr ? '*' : ''))].join();
  const sentinel = state.more?.[catId] ? `<div class="more-sentinel" data-more="${esc(catId)}">${SPIN}Loading older articles…</div>` : '';
  const status = statusHtml();
  if (page.dataset.sig === sig && inner.firstChild) {
    const el = $('.status', inner);
    if (el && el.innerHTML !== status) el.innerHTML = status;
    return;
  }
  page.dataset.sig = sig;
  const foot = FOOTER; // (unreachable sources are shown in Settings, with a red dot on the button)
  const nudge = state.config.translation?.enabled && !state.config.sections.length && state.config.feeds.length
    ? `<div class="nudge"><div><b>Everything is in one long list.</b> Split it into sections, like <i>World</i>, <i>Tech</i> or your city, and swipe between them.</div><button class="btn" data-open-sections>Choose sections</button></div>` : '';
  const sorting = `${nudge}<div class="status">${status}</div>`;
  // Keep the card at the top of the screen where it is, even if new articles arrive above it.
  let anchor = null;
  if (quiet && page.scrollTop > 0) {
    const top = page.getBoundingClientRect().top;
    const c = [...inner.querySelectorAll('.card')].find((el) => el.getBoundingClientRect().bottom > top);
    if (c) anchor = { id: c.dataset.id, y: c.getBoundingClientRect().top };
  }
  inner.classList.toggle('quiet', quiet);
  inner.querySelectorAll('.card').forEach((c) => seenObserver.unobserve(c));
  inner.querySelectorAll('.more-sentinel').forEach((m) => moreObserver.unobserve(m));
  const watchMore = () => inner.querySelectorAll('.more-sentinel').forEach((m) => moreObserver.observe(m));
  if (!all.length) {
    inner.innerHTML = `${sorting}<div class="empty"><div class="big">🌙</div>Nothing here yet.<br>New articles arrive every hour.</div>${foot}`;
    return;
  }
  const items = state.seenMode === 'hide' ? all.filter((it) => !shownSeen.has(it.id)) : all;
  if (!items.length) {
    // Everything loaded is read: older pages may still hold unread ones, so the sentinel keeps loading.
    inner.innerHTML = sentinel ? `${sorting}${sentinel}${foot}` : `${sorting}<div class="empty"><div class="big">✓</div>You're all caught up.<br>
      <button class="btn" data-seen-mode="dim">Show ${all.length} read article${all.length > 1 ? "s" : ""}</button></div>${foot}`;
    watchMore();
    return;
  }
  let html = sorting, last = '';
  items.forEach((it, i) => {
    const label = dayLabel(it.date);
    if (i > 0 && label !== last) html += `<div class="section-label">${esc(label)}</div>`;
    last = label;
    html += cardHtml(it, i, i === 0);
  });
  inner.innerHTML = html + sentinel + foot;
  watchMore();
  if (anchor) {
    const c = inner.querySelector(`.card[data-id="${CSS.escape(anchor.id)}"]`);
    if (c) page.scrollTop += c.getBoundingClientRect().top - anchor.y;
  }
  inner.querySelectorAll('.card').forEach((c) => { if (!isSeen(c.dataset.id)) seenObserver.observe(c); });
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
  dim: { next: 'hide', short: 'Read: dimmed', label: 'Articles you opened or scrolled past are dimmed', icon: '<svg viewBox="0 0 24 24"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><path d="M12 9a3 3 0 0 0 0 6z" fill="currentColor"/><circle cx="12" cy="12" r="3"/></svg>' },
  hide: { next: 'show', short: 'Read: hidden', label: 'Articles you opened or scrolled past are hidden', icon: '<svg viewBox="0 0 24 24"><path d="M3 3l18 18"/><path d="M10.6 5.1A10.4 10.4 0 0 1 12 5c6.4 0 10 7 10 7a17 17 0 0 1-3.2 4M6.6 6.6A17.6 17.6 0 0 0 2 12s3.6 7 10 7a9.7 9.7 0 0 0 5.4-1.6"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/></svg>' },
  show: { next: 'dim', short: 'Read: shown', label: 'Articles you opened or scrolled past look like new ones', icon: '<svg viewBox="0 0 24 24"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>' },
};
function syncSeenBtn() {
  const b = $('#seenBtn');
  b.innerHTML = `${SEEN_MODES[state.seenMode].icon}<span>${SEEN_MODES[state.seenMode].short}</span>`;
  b.setAttribute('aria-label', `${SEEN_MODES[state.seenMode].label}. Tap to change.`);
  b.title = `${SEEN_MODES[state.seenMode].label} (tap to change)`;
  b.classList.toggle('on', state.seenMode !== 'show');
}
function setSeenMode(mode, announce = true) {
  state.seenMode = mode;
  localStorage.setItem('seenMode', mode);
  document.body.dataset.seen = mode;
  syncSeenBtn();
  snapshotSeen();
  renderAll(); // re-render applies everything seen so far
  if (announce) toast(SEEN_MODES[mode].label);
}
$('#seenBtn').onclick = () => setSeenMode(SEEN_MODES[state.seenMode].next);
syncSeenBtn();

pager.addEventListener('click', (e) => {
  const seenMode = e.target.closest('[data-seen-mode]');
  if (seenMode) return setSeenMode(seenMode.dataset.seenMode);
  if (e.target.closest('[data-open-sections]')) return openSheet('sections');
  const card = e.target.closest('.card');
  if (!card) return;
  const item = findItem(card.dataset.id);
  if (item) openReader(item, card);
});

/* ------------------------------ reader ------------------------------ */
const reader = $('#reader');
let current = null;

function openReader(item, card) {
  current = { item, mode: wantsTr(item) ? 'tr' : 'orig', translated: null, content: state.bodies.get(item.id) ?? null };
  readSet.add(item.id); saveRead(); queueSync('read', item.id);
  card?.classList.add('read');
  $('#openBtn').href = item.link ? outLink(item.link) : '#';
  $('#readerScroll').scrollTop = 0;
  renderArticle();
  reader.classList.add('open'); reader.setAttribute('aria-hidden', 'false');
  history.pushState({ overlay: 'reader' }, '');
  if (current.content == null) loadBody(current);
  else if (current.mode === 'tr') translateArticle();
}
// Bodies aren't in the list response (it stays small); fetch one when its article is opened.
async function loadBody(ctx) {
  try {
    const { content } = await api(`/api/article?id=${encodeURIComponent(ctx.item.id)}`);
    ctx.content = content;
    if (state.bodies.size > 200) state.bodies.clear();
    state.bodies.set(ctx.item.id, content);
  } catch (e) {
    ctx.content = ctx.item.summary || '';
    toast(e.message);
  }
  if (current !== ctx) return;
  renderArticle();
  if (ctx.mode === 'tr') translateArticle();
}
function closeReader() {
  reader.classList.remove('open'); reader.setAttribute('aria-hidden', 'true');
  current = null;
}

function renderArticle() {
  const { item, mode } = current;
  const feed = feedById(item.feedId);
  const en = mode === 'tr';
  const to = targetOf(item) || preferredLang();
  const canTr = state.config.translation?.enabled;
  const seg = $('#langSeg');
  seg.hidden = !canTr;
  seg.querySelector('[data-mode="tr"]').textContent = langName(to);
  seg.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.mode === mode));

  const title = en ? enTitle(item) || item.title : item.title;
  const date = item.date ? new Date(item.date).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
  const art = $('#article');
  art.innerHTML = `
    ${item.image ? `<img class="a-hero" src="${esc(item.image)}" alt="" referrerpolicy="no-referrer" onerror="this.remove()">` : ''}
    <div class="a-head">
      <div class="a-meta">${favicon(feed, item)}<span class="src">${esc(feed?.title || '')}</span><span class="when">${esc(date)}</span></div>
      <h2 class="a-title" dir="auto">${esc(title)}</h2>
      ${item.author ? `<div class="a-byline">By ${esc(item.author)}</div>` : ''}
    </div>
    ${current.content == null ? `<div class="a-note busy">${SPIN}Loading…</div>`
      : en && !current.translated ? `<div class="a-note busy">${SPIN}Translating to ${esc(langName(to))}…</div>` : ''}
    ${en && current.translated ? `<div class="a-note">${GLOBE}Machine-translated to ${esc(langName(to))}. <button class="linkish" data-orig>Show original</button></div>` : ''}
    <div class="prose" dir="auto"></div>
    ${item.link ? `<a class="read-original" href="${esc(outLink(item.link))}" target="_blank" rel="noopener">Read full article <svg viewBox="0 0 24 24"><path d="M5 12h14M13 6l6 6-6 6"/></svg></a>` : ''}`;
  const body = en && current.translated ? current.translated : sanitize(current.content ?? item.summary, item.link, item.image);
  $('.prose', art).appendChild(body.cloneNode ? body.cloneNode(true) : body);
}

const BLOCKS = 'p, li, h1, h2, h3, h4, h5, h6, blockquote, figcaption, td, th, dt, dd';
async function translateArticle() {
  const ctx = current;
  if (!ctx || ctx.translated || ctx.busy || ctx.content == null) return;
  ctx.busy = true;
  ctx.to = targetOf(ctx.item) || preferredLang();
  try {
    const wrap = document.createElement('div');
    wrap.appendChild(sanitize(ctx.content || ctx.item.summary, ctx.item.link, ctx.item.image));
    let blocks = [...wrap.querySelectorAll(BLOCKS)].filter((el) => !el.querySelector(BLOCKS) && el.textContent.trim());
    if (!blocks.length && wrap.textContent.trim()) blocks = [wrap];
    blocks = blocks.slice(0, 160);
    const [titleOut, ...bodyOut] = await Promise.all([
      enTitle(ctx.item) ? Promise.resolve([enTitle(ctx.item)]) : translate([ctx.item.title], false, ctx.to),
      blocks.length ? translate(blocks.map((b) => b.innerHTML), true, ctx.to) : Promise.resolve([]),
    ]).then(([t, b]) => [t[0], ...b]);
    state.tr.set(`${ctx.to}|${ctx.item.title}`, titleOut);
    blocks.forEach((b, i) => { b.replaceChildren(sanitize(bodyOut[i] ?? b.innerHTML, ctx.item.link, ctx.item.image)); });
    const frag = document.createDocumentFragment();
    while (wrap.firstChild) frag.appendChild(wrap.firstChild);
    ctx.translated = frag;
    if (current === ctx && ctx.mode === 'tr') renderArticle();
  } catch (e) {
    toast(`Translation failed: ${e.message}`);
    if (current === ctx) { ctx.mode = 'orig'; renderArticle(); }
  } finally {
    ctx.busy = false;
  }
}

$('#article').addEventListener('click', (e) => {
  if (e.target.closest('[data-orig]') && current) { current.mode = 'orig'; renderArticle(); }
});

$('#langSeg').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b || !current || current.mode === b.dataset.mode) return;
  current.mode = b.dataset.mode;
  renderArticle();
  if (current.mode === 'tr') translateArticle();
});
$('#readerClose').onclick = () => history.back();
$('#shareBtn').onclick = async () => {
  if (!current) return;
  const { item } = current;
  const title = current.mode === 'tr' ? enTitle(item) || item.title : item.title;
  const url = outLink(item.link);
  try {
    if (navigator.share) await navigator.share({ title, url });
    else { await navigator.clipboard.writeText(url); toast('Link copied'); }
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

const configOf = (c) => ({ sections: c.sections, feeds: c.feeds });
function openSheet(tab) {
  draft = structuredClone(configOf(state.config));
  let saved = null; try { saved = localStorage.getItem('sheetTab'); } catch {}
  sheetTab = tab || (!draft.feeds.length ? 'sources' : saved || 'sections');
  $('#sheetTabs').querySelectorAll('button').forEach((b) => { b.classList.toggle('on', b.dataset.tab === sheetTab); b.setAttribute('aria-selected', b.dataset.tab === sheetTab); });
  renderSheet();
  loadSuggestions();
  sheet.classList.add('open'); scrim.classList.add('open'); sheet.setAttribute('aria-hidden', 'false');
  history.pushState({ overlay: 'sheet' }, '');
}
// Admins get their own sheet (shield icon in the header): users and costs stay out of everyone's Sources sheet.
const adminSheet = $('#adminSheet');
function renderAdmin() {
  const u = adminUsers?.users || [];
  const week = Date.now() - 7 * 86400e3;
  const active = u.filter((x) => x.lastSeen && Date.parse(x.lastSeen) > week).length;
  const cost = u.reduce((n, x) => n + (x.cost || 0), 0);
  $('#adminBody').innerHTML = `
    ${adminUsers?.users ? `<div class="admin-stats">
      <div><b>${u.length}</b><span>accounts</span></div>
      <div><b>${active}</b><span>active this week</span></div>
      <div><b>${usd(cost)}</b><span>OpenAI, 30 days</span></div>
      <div><b>${awsCost?.thisMonth ? usd(awsCost.thisMonth.total) : '…'}</b><span>AWS, this month</span></div>
    </div>` : ''}
    ${usageHtml()}
    ${awsHtml()}
    ${usersHtml()}`;
}
// AWS cost of this stack (Cost Explorer, refreshed at most every 12 h by the server).
let awsCost = null;
async function loadAws(refresh = false) {
  try { awsCost = await api(`/api/admin/aws${refresh ? '?refresh=1' : ''}`); } catch (e) { awsCost = { error: e.message }; }
}
$('#adminBody').addEventListener('click', async (e) => {
  const b = e.target.closest('[data-aws-refresh]');
  if (!b) return;
  b.disabled = true; b.textContent = 'Updating…';
  await loadAws(true);
  renderAdmin();
});
function awsHtml() {
  if (!awsCost || awsCost.off) return '';
  if (awsCost.error && !awsCost.thisMonth) return `<div class="usage">AWS cost unavailable: ${esc(awsCost.error)}</div>`;
  const rows = (awsCost.thisMonth?.services || []).map((x) => `<tr><td>${esc(x.name)}</td><td>${usd(x.usd)}</td></tr>`).join('');
  const when = awsCost.at ? new Date(awsCost.at).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
  return `<div class="group admin-users">
    <div class="group-head"><h3>AWS · ${usd(awsCost.thisMonth?.total || 0)} this month</h3></div>
    <div class="note">Stack <b>${esc(awsCost.stack || '')}</b>, from AWS Cost Explorer (it lags about a day). Last month: ${usd(awsCost.lastMonth?.total || 0)}.
      The Route 53 zone ($0.50/month) and the sign-in certificate aren't part of the stack and aren't counted. Updated ${esc(when)}.
      <button class="linkish" data-aws-refresh>Update now</button></div>
    ${rows ? `<table><thead><tr><th>Service</th><th>Cost</th></tr></thead><tbody>${rows}</tbody></table>` : '<div class="note">No costs recorded for this stack yet this month.</div>'}
  </div>`;
}

function openAdmin() {
  renderAdmin();
  adminSheet.classList.add('open'); scrim.classList.add('open'); adminSheet.setAttribute('aria-hidden', 'false');
  history.pushState({ overlay: 'admin' }, '');
  Promise.all([loadUsage(), loadUsers(), loadAws()]).then(renderAdmin);
}
function closeAdmin() {
  adminSheet.classList.remove('open'); scrim.classList.remove('open'); adminSheet.setAttribute('aria-hidden', 'true');
}
const syncAdminBtn = () => { $('#adminBtn').hidden = !state.config?.user?.admin; };
$('#adminBtn').onclick = openAdmin;
$('#adminDone').onclick = () => history.back();

function closeSheet() {
  sheet.classList.remove('open'); scrim.classList.remove('open'); sheet.setAttribute('aria-hidden', 'true');
  if (draft) commitDraft();
}

const ICON = {
  up: '<svg viewBox="0 0 24 24"><path d="M6 15l6-6 6 6"/></svg>',
  down: '<svg viewBox="0 0 24 24"><path d="M6 9l6 6 6-6"/></svg>',
  trash: '<svg viewBox="0 0 24 24"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3"/></svg>',
  plus: '<svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>',
};

// OpenAI cost of the last 30 days: the real billed amount with an admin key, else an estimate from counted tokens.
let usage = null;
const usd = (v) => `$${v < 0.01 && v > 0 ? v.toFixed(4) : v.toFixed(2)}`;
function usageHtml() {
  if (!state.config.translation?.enabled || !state.config.user?.admin) return '';
  if (!usage) return `<div class="usage">OpenAI, last 30 days: …</div>`;
  if (usage.error) return `<div class="usage">OpenAI cost unavailable: ${esc(usage.error)}</div>`;
  const tokens = `${(usage.tokens / 1000).toFixed(usage.tokens < 10000 ? 1 : 0)}k tokens`;
  const main = usage.billed != null
    ? `<b>${usd(usage.billed)}</b> billed by OpenAI <span>(whole account)</span>`
    : `<b>≈ ${usd(usage.estimate)}</b> <span>estimated from ${tokens}${usage.unpriced.length ? `, no price known for ${esc(usage.unpriced.join(', '))}` : ''}</span>`;
  return `<div class="usage">OpenAI, last 30 days: ${main}${usage.billedError ? `<br><span>Couldn't read billing (${esc(usage.billedError)}); ≈ ${usd(usage.estimate)} estimated</span>` : ''}</div>`;
}
// Admins: every account, its number of sources, last visit and the OpenAI cost its visits caused (estimate).
let adminUsers = null;
function usersHtml() {
  if (!state.config.user?.admin || !state.config.accounts) return '';
  const head = `<div class="group-head"><h3>Users${adminUsers?.users ? ` · ${adminUsers.users.length}` : ''}</h3></div>`;
  if (!adminUsers) return `<div class="group admin-users">${head}<div class="note">…</div></div>`;
  if (adminUsers.error) return `<div class="group admin-users">${head}<div class="note">Couldn't load: ${esc(adminUsers.error)}</div></div>`;
  const rows = adminUsers.users.map((u) => `<tr>
      <td class="email">${esc(u.email || u.id)}</td>
      <td>${u.feeds ?? '–'}</td>
      <td>${u.lastSeen ? ago(Date.parse(u.lastSeen)) : '–'}</td>
      <td>${usd(u.cost || 0)}</td>
    </tr>`).join('');
  return `<div class="group admin-users">${head}
    <div class="note">Cost: estimated OpenAI spend from each user's visits, last ${adminUsers.days} days. Shared work counts for whoever's visit triggered it.</div>
    <table><thead><tr><th>Account</th><th>Sources</th><th>Last visit</th><th>Cost</th></tr></thead><tbody>${rows}</tbody></table>
  </div>`;
}
async function loadUsers() {
  if (!state.config.user?.admin || !state.config.accounts) return;
  try { adminUsers = await api('/api/admin/users'); } catch (e) { adminUsers = { error: e.message }; }
  const el = $('#adminBody .admin-users');
  if (el) el.outerHTML = usersHtml();
}
// Ready-made sections, one tap each: a good description is what makes the sorting work.
const SECTION_PRESETS = [
  ['World politics', 'elections, governments, wars and diplomacy around the world'],
  ['Tech & startups', 'startups, venture capital, big tech companies, products and gadgets'],
  ['AI & research', 'new AI models, research papers, labs and scientific breakthroughs in AI and robotics'],
  ['Business & markets', 'companies, the economy, markets, deals and finance'],
  ['Science & health', 'scientific discoveries, medicine, health and space'],
  ['Climate & energy', 'climate change, environment, energy and the green transition'],
  ['Culture', 'books, film, music, art, design and ideas'],
  ['Sports', 'football and every other sport, results and transfers'],
  ['Germany', 'German politics, economy and society'],
  ['Iran', 'politics, society, economy and human rights in Iran'],
];
function presetChips(sections, first = false) {
  const have = new Set(sections.map((x) => x.name.trim().toLowerCase()));
  const left = SECTION_PRESETS.map((p, i) => [p, i]).filter(([[n]]) => !have.has(n.toLowerCase()));
  if (!left.length) return '';
  return `<div class="presets${first ? ' first' : ''}"><div class="presets-label">${first ? 'Start with a few of these (tap to add):' : 'Or add a ready-made one:'}</div>${left.map(([[n], i]) => `<button class="preset" data-act="preset" data-i="${i}">+ ${esc(n)}</button>`).join('')}</div>`;
}

// Suggested sources: a short, hand-picked catalogue by topic (public/suggested.json). One tap adds a source;
// languages other than yours are marked for English, like any feed you add.
let suggestions = null, suggTab = 0;
function suggestionsHtml() {
  if (!suggestions?.groups?.length) return '';
  const g = suggestions.groups[suggTab] || suggestions.groups[0];
  const have = new Set(draft.feeds.map((f) => f.url));
  return `<div class="group" id="suggested">
    <div class="group-head"><h3>Suggested sources</h3></div>
    <label class="sugg-pick">Browse
      <select data-act="suggsel" aria-label="Suggested sources by topic">${suggestions.groups.map((x, i) => `<option value="${i}" ${i === suggTab ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}</select>
    </label>
    <div class="note">${esc(g.blurb)}</div>
    ${g.feeds.map((f, j) => `
      <div class="row sugg-row">
        ${favicon(f)}
        <div class="info"><div class="name">${esc(f.title)}${f.lang !== 'en' ? `<span class="lang">${esc(f.lang)}</span>` : ''}</div><div class="host">${esc(hostOf(f.url))}</div></div>
        <button class="add" data-act="suggadd" data-j="${j}" ${have.has(f.url) ? 'disabled' : ''}>${have.has(f.url) ? 'Added' : 'Add'}</button>
      </div>`).join('')}
  </div>`;
}
async function loadSuggestions() {
  if (suggestions) return;
  try { suggestions = await fetch('/suggested.json').then((r) => r.json()); } catch { return; }
  if (draft) { const y = $('#sheetBody').scrollTop; renderSheet(); $('#sheetBody').scrollTop = y; }
}
const isNativeLang = (lang) => (state.config.translation?.native || ['en']).some((n) => lang === n || lang.startsWith(n + '-'));
// Default for a new source: as published if it's in a language you read, otherwise your preferred language.
const autoTo = (lang) => (state.config.translation?.enabled && lang && !isNativeLang(lang) ? preferredLang() : '');
function langSelect(value, attrs, label, withAuto = false) {
  const opts = [
    ...(withAuto ? [['auto', 'Automatic']] : []),
    ['', 'Original language'],
    ...langCodes().map((c) => [c, langName(c)]),
  ];
  return `<select class="lang-select" ${attrs} aria-label="${esc(label)}">${opts.map(([v, n]) => `<option value="${v}" ${v === value ? 'selected' : ''}>${esc(n)}</option>`).join('')}</select>`;
}

async function loadUsage() {
  if (!state.config.translation?.enabled || !state.config.user?.admin) return;
  try { usage = await api('/api/usage'); } catch (e) { usage = { error: e.message }; }
  const el = $('#adminBody .usage');
  if (el) el.outerHTML = usageHtml();
}

// The sheet has two tabs, one job each: Sections (the pages you swipe between) and Sources (where articles come from).
let sheetTab = null;
function setSheetTab(tab) {
  sheetTab = tab;
  try { localStorage.setItem('sheetTab', tab); } catch {}
  $('#sheetTabs').querySelectorAll('button').forEach((b) => { b.classList.toggle('on', b.dataset.tab === tab); b.setAttribute('aria-selected', b.dataset.tab === tab); });
  renderSheet();
  $('#sheetBody').scrollTop = 0;
}
$('#sheetTabs').addEventListener('click', (e) => { const b = e.target.closest('[data-tab]'); if (b && b.dataset.tab !== sheetTab) setSheetTab(b.dataset.tab); });

function renderSheet() {
  const trOn = state.config.translation?.enabled;
  const body = $('#sheetBody');
  const { sections, feeds } = draft;
  const bad = new Map(state.errors.filter((e) => e.feedId).map((e) => [e.feedId, e.error])); // from the last refresh
  const counts = state.counts || {};
  $('#settingsBtn').classList.toggle('alert', state.errors.length > 0);

  const tabsDemo = (names) => `<div class="demo-tabs" aria-hidden="true">${names.map((n, i) => `<span class="${i === 0 ? 'on' : ''}">${esc(n)}</span>`).join('')}</div>`;
  const sectionsTab = sections.length ? `
    <div class="tab-intro"><b>Sections are the pages you swipe between.</b> HouRSS puts every article from your sources into the one it's most about.</div>
    <div class="group" id="sections">
      <div class="group-head"><h3>Your sections · ${sections.length}</h3></div>
      ${sections.map((sec, si) => `
        <div class="sec-row" data-si="${si}">
          <div class="sec-fields">
            <div class="sec-top">
              <input class="sec-name" value="${esc(sec.name)}" data-act="secname" placeholder="Name, e.g. Munich" aria-label="Section name" maxlength="60">
              ${sec.id && counts[sec.id] != null ? `<span class="sec-count">${counts[sec.id]} today</span>` : '<span class="sec-count">new</span>'}
            </div>
            <input class="sec-desc" value="${esc(sec.description || '')}" data-act="secdesc" placeholder="What belongs here, e.g. events, city news, transport" aria-label="What belongs in this section" maxlength="300">
          </div>
          <button class="mini" data-act="secup" aria-label="Move up" ${si === 0 ? 'disabled style="opacity:.3"' : ''}>${ICON.up}</button>
          <button class="mini" data-act="secdown" aria-label="Move down" ${si === sections.length - 1 ? 'disabled style="opacity:.3"' : ''}>${ICON.down}</button>
          <button class="mini" data-act="delsec" aria-label="Delete section">${ICON.trash}</button>
        </div>`).join('')}
      <button class="add-sec" data-act="addsec">${ICON.plus} Create your own section</button>
    </div>
    ${presetChips(sections)}
    <div class="hint">A name and a few words are enough; the words help HouRSS decide. Changes are saved when you tap <b>Done</b>.</div>` : `
    <div class="why-sections">
      ${tabsDemo(['World', 'Tech', 'Munich', 'Culture'])}
      <h3>Why sections?</h3>
      <p>Instead of one endless list, your news is split into a few pages you swipe between, one per topic you care about.
        You decide the topics. HouRSS reads every article and puts it on the right page, whichever outlet wrote it.</p>
    </div>
    ${presetChips(sections, true)}
    <button class="btn ghost add-own" data-act="addsec">${ICON.plus} Create your own section</button>
    <div class="hint">Name it and add a few words, e.g. <b>Munich</b>: <i>events, city news, transport</i>. Changes are saved when you tap <b>Done</b>.
      ${feeds.length ? '' : '<br><button class="linkish" data-goto="sources">You have no sources yet: add some first →</button>'}</div>`;

  const sourcesTab = `
    <div class="tab-intro"><b>Sources are where articles come from</b>: news sites, blogs, newsletters, anything with an RSS feed.
      Every hour HouRSS checks them all.</div>
    <form class="form" id="addForm">
      <h3>Add a source</h3>
      <input class="field" name="url" type="url" placeholder="Feed link, e.g. https://example.com/feed.xml" required inputmode="url" autocomplete="off">
      ${trOn ? `<label class="read-in">Read it in ${langSelect('auto', 'name="to"', 'Language to read this source in', true)}</label>` : ''}
      <button class="btn" type="submit">Add source</button>
    </form>
    <div class="group">
      <div class="group-head"><h3>Your sources${feeds.length ? ` · ${feeds.length}` : ''}</h3></div>
      ${feeds.length ? '' : '<div class="note">None yet. Add a link above, or pick some below.</div>'}
      ${bad.size ? `<div class="note bad-note">${bad.size} source${bad.size > 1 ? 's' : ''} couldn't be reached on the last refresh (red). Fix the link, or remove the source.</div>` : ''}
      ${trOn && feeds.length ? `<div class="note">The menu on each source is the language you read it in. In an article you can always switch back to the original.</div>` : ''}
      ${feeds.map((f, fi) => `
        <div class="row${bad.has(f.id) ? ' bad' : ''}" data-fi="${fi}">
          ${favicon(f)}
          <div class="info">
            <div class="name">${esc(f.title)}</div>
            <input class="url" data-act="url" value="${esc(f.url)}" type="url" inputmode="url" spellcheck="false" autocomplete="off" aria-label="Feed link of ${esc(f.title)}">
            ${bad.has(f.id) ? `<div class="err">Couldn't reach: ${esc(bad.get(f.id))}</div>` : ''}
          </div>
          ${trOn ? langSelect(feedTo(f), 'data-act="to"', `Language for ${f.title}`) : ''}
          <button class="mini" data-act="delfeed" aria-label="Remove">${ICON.trash}</button>
        </div>`).join('')}
    </div>
    ${suggestionsHtml()}
    <div class="btn-row">
      <label class="btn ghost">Import OPML<input type="file" accept=".opml,.xml,text/xml" id="opmlFile" hidden></label>
      <a class="btn ghost" href="/api/opml" download id="exportBtn">Export OPML</a>
    </div>
    <div class="hint" style="padding-top:10px">Import adds the file's feeds (its folders are ignored) and isn't kept. Export downloads your sources as an OPML file.</div>`;

  body.innerHTML = `
    ${trOn ? '' : `<div class="hint">AI is off: add <code>OPENAI_API_KEY=…</code> to .env and restart the server. Without it, everything shows in one list.</div>`}
    ${sheetTab === 'sections' ? sectionsTab : sourcesTab}
    <details class="group howto">
      <summary>How HouRSS works</summary>
      <ol>
        <li><b>Sources</b> are where articles come from: paste a feed link, import OPML, or pick suggestions.</li>
        <li><b>Sections</b> are the pages you swipe between: a name and a few words each, e.g. <i>"Munich: events, city news"</i>.</li>
        <li><b>Every hour</b> HouRSS fetches all sources and puts each new article into the section it fits best.</li>
        <li><b>Languages:</b> choose per source what to read it in; articles keep an Original button.</li>
        <li>Only the last 24 hours are kept, so once you've gone through your sections, you're done.</li>
      </ol>
    </details>
    ${privacyHtml()}
    ${state.config.accounts ? `<div class="hint" style="padding-top:14px">Signed in as <b>${esc(state.config.user?.email || '')}</b></div><button class="btn ghost" id="logoutBtn" style="width:100%;margin-top:6px">Log out</button>` : ''}`;
}

// GDPR: what's stored, your Analytics choice, and your rights to get or erase your data.
let deleting = false;
function analyticsChoice() { try { return localStorage.getItem('analytics'); } catch { return null; } }
function privacyHtml() {
  const ga = !!authInfo?.ga, on = analyticsChoice() === 'yes';
  return `<details class="group privacy" id="privacyBox">
    <summary>Privacy &amp; your data</summary>
    <div class="note">
      <b>What HouRSS keeps about you:</b> your email (to sign in), your sources and sections, which articles you've seen (24 hours),
      and when you last visited. Nobody browses your sources or reading: the admin view shows only counts. Nothing is sold or shared, and there are no ads.
      Articles' headlines (never anything about you) are sent to OpenAI for sorting and translation. Stored in the EU (AWS Frankfurt).
    </div>
    ${ga ? `<label class="priv-row"><span><b>Count my visits</b> with Google Analytics (cookies; nothing you read is sent)</span>
      <span class="switch"><input type="checkbox" data-act="analytics" ${on ? 'checked' : ''}><span></span></span></label>` : ''}
    <div class="priv-links">
      <a href="/privacy.html" target="_blank" rel="noopener">Privacy policy</a>
      <a href="/api/me/data" download>Download my data</a>
      ${state.config.accounts ? '<button class="linkish danger" data-act="delacct">Delete my account</button>' : ''}
    </div>
    ${deleting ? `<form class="del-form" id="delForm">
      <div>This permanently deletes your account, sources, sections and reading history. It can't be undone.</div>
      <input class="field" name="confirm" placeholder="Type DELETE to confirm" autocomplete="off" autocapitalize="characters">
      <div class="btn-row"><button class="btn ghost" type="button" data-act="delcancel">Cancel</button><button class="btn danger-btn" type="submit">Delete forever</button></div>
    </form>` : ''}
  </details>`;
}
function clearAnalyticsCookies() {
  for (const c of document.cookie.split(';')) {
    const name = c.split('=')[0].trim();
    if (!/^_ga/.test(name)) continue;
    for (const domain of ['', location.hostname, '.' + location.hostname.split('.').slice(-2).join('.')]) {
      document.cookie = `${name}=; Max-Age=0; path=/${domain ? `; domain=${domain}` : ''}`;
    }
  }
}

$('#sheetBody').addEventListener('click', async (e) => {
  if (e.target.closest('#logoutBtn')) {
    await fetch('/api/logout', { method: 'POST' });
    forgetDevice();
    localStorage.removeItem('uid');
    location.replace('/');
    return;
  }
  if (e.target.closest('#exportBtn') && draft && JSON.stringify(draft) !== JSON.stringify(configOf(state.config))) {
    e.preventDefault(); // save pending edits first so the export includes them
    await commitDraft();
    draft = structuredClone(configOf(state.config));
    location.href = '/api/opml';
    return;
  }
  const go = e.target.closest('[data-goto]');
  if (go) return setSheetTab(go.dataset.goto);
  const pa = e.target.closest('[data-act="delacct"], [data-act="delcancel"]');
  if (pa) {
    deleting = pa.dataset.act === 'delacct';
    renderSheet(); $('#privacyBox').open = true;
    if (deleting) { $('#delForm input').focus(); $('#delForm').scrollIntoView({ block: 'center' }); }
    return;
  }
  const btn = e.target.closest('button[data-act]');
  if (!btn) return;
  const act = btn.dataset.act;
  const secs = draft.sections;
  const si = Number(btn.closest('[data-si]')?.dataset.si);
  if (act === 'preset') {
    const [name, description] = SECTION_PRESETS[Number(btn.dataset.i)];
    secs.push({ name, description });
    toast(`Added section ${name}`);
    const y = $('#sheetBody').scrollTop; renderSheet(); $('#sheetBody').scrollTop = y;
    return;
  }
  if (act === 'suggtab') { suggTab = Number(btn.dataset.i); }
  else if (act === 'suggadd') {
    const f = suggestions.groups[suggTab].feeds[Number(btn.dataset.j)];
    if (!draft.feeds.some((x) => x.url === f.url)) draft.feeds.push({ title: f.title, url: f.url, to: autoTo(f.lang) });
    toast(`Added ${f.title}`);
  }
  if (act === 'suggtab' || act === 'suggadd') {
    const y = $('#sheetBody').scrollTop; renderSheet(); $('#sheetBody').scrollTop = y;
    return;
  }
  if (act === 'addsec') {
    secs.push({ name: '', description: '' });
    renderSheet();
    $(`[data-si="${secs.length - 1}"] .sec-name`)?.focus();
    return;
  }
  if (act === 'secup' && si > 0) [secs[si - 1], secs[si]] = [secs[si], secs[si - 1]];
  else if (act === 'secdown' && si < secs.length - 1) [secs[si + 1], secs[si]] = [secs[si], secs[si + 1]];
  else if (act === 'delsec') secs.splice(si, 1);
  else if (act === 'delfeed') draft.feeds.splice(Number(btn.closest('[data-fi]').dataset.fi), 1);
  else return;
  renderSheet();
});
$('#sheetBody').addEventListener('input', (e) => {
  const el = e.target, si = Number(el.closest('[data-si]')?.dataset.si);
  if (el.dataset.act === 'secname') draft.sections[si].name = el.value;
  if (el.dataset.act === 'secdesc') draft.sections[si].description = el.value;
});
$('#sheetBody').addEventListener('change', async (e) => {
  const el = e.target;
  if (el.id === 'opmlFile' && el.files[0]) {
    const label = el.closest('label');
    const file = el.files[0];
    el.value = ''; // allow re-selecting the same file
    label.firstChild.textContent = 'Importing…';
    label.style.pointerEvents = 'none';
    try {
      await commitDraft();
      const { sections, feeds, summary } = await api('/api/import-opml', { method: 'POST', body: await file.text() });
      state.config = { ...state.config, sections, feeds };
      draft = structuredClone(configOf(state.config));
      buildShell(); renderSheet(); loadFresh(); // fetch and sort the new sources now
      toast(summary.added ? `Added ${summary.added} source${summary.added > 1 ? 's' : ''}${summary.skipped ? ` (${summary.skipped} already there)` : ''}`
                          : `Nothing new — all ${summary.skipped} sources are already there`);
    } catch (err) {
      toast(err.message);
      renderSheet();
    }
    return;
  }
  if (el.dataset.act === 'analytics') {
    try { localStorage.setItem('analytics', el.checked ? 'yes' : 'no'); } catch {}
    if (el.checked) { toast('Thanks. Visits will be counted from the next page load.'); return; }
    clearAnalyticsCookies();
    toast('Analytics is off, and its cookies are deleted.');
    return;
  }
  if (el.dataset.act === 'suggsel') { suggTab = Number(el.value); const y = $('#sheetBody').scrollTop; renderSheet(); $('#sheetBody').scrollTop = y; return; }
  if (el.dataset.act === 'to') { const f = draft.feeds[Number(el.closest('[data-fi]').dataset.fi)]; f.to = el.value; delete f.translate; }
  if (el.dataset.act === 'url') {
    const feed = draft.feeds[Number(el.closest('[data-fi]').dataset.fi)];
    const url = el.value.trim();
    if (!url || url === feed.url) { el.value = feed.url; return; }
    el.disabled = true;
    try {
      await api(`/api/probe?url=${encodeURIComponent(url)}`); // only keep links that work
      feed.url = url;
      state.errors = state.errors.filter((e) => e.feedId !== feed.id);
      toast(`Link updated: ${feed.title}`);
    } catch (err) {
      toast(`That link doesn't work: ${err.message}`);
    }
    renderSheet();
  }
});
$('#sheetBody').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (e.target.id === 'delForm') {
    const confirm = e.target.confirm.value.trim().toUpperCase();
    if (confirm !== 'DELETE') { toast('Type DELETE to confirm'); return; }
    try {
      await api('/api/me/delete', { method: 'POST', body: JSON.stringify({ confirm }) });
      forgetDevice(); try { localStorage.clear(); } catch {}
      location.replace('/?login_error=' + encodeURIComponent('Your account and all its data are deleted.'));
    } catch (err) { toast(`Couldn't delete: ${err.message}`); }
    return;
  }
  const form = e.target, btn = $('button', form);
  const url = form.url.value.trim();
  btn.disabled = true; btn.textContent = 'Checking feed…';
  try {
    if (draft.feeds.some((f) => f.url === url)) throw new Error('Already one of your sources');
    const info = await api(`/api/probe?url=${encodeURIComponent(url)}`);
    const lang = (info.language || '').toLowerCase();
    const choice = form.to?.value || 'auto';
    draft.feeds.push({ title: info.title || hostOf(url), url, to: choice === 'auto' ? autoTo(lang) : choice });
    renderSheet();
    toast(`Added ${info.title || url}`);
  } catch (err) {
    toast(err.message);
    btn.disabled = false; btn.textContent = 'Add source';
  }
});

async function commitDraft() {
  const next = { sections: draft.sections.filter((s) => s.name.trim()), feeds: draft.feeds };
  draft = null;
  if (JSON.stringify(next) === JSON.stringify(configOf(state.config))) return;
  const currentId = views()[state.index]?.id;
  try {
    const saved = await api('/api/config', { method: 'PUT', body: JSON.stringify(next) });
    state.config = { ...state.config, ...saved };
    const ni = views().findIndex((v) => v.id === currentId);
    state.index = ni >= 0 ? ni : 0;
    buildShell();
    loadFresh(); // fetches new sources, and re-sorts when the sections changed
  } catch (e) { toast(`Save failed: ${e.message}`); }
}

$('#settingsBtn').onclick = () => openSheet();
$('#sheetDone').onclick = () => history.back();
scrim.onclick = () => history.back();

// Back button / gesture closes overlays.
addEventListener('popstate', () => {
  if (reader.classList.contains('open')) closeReader();
  else if (adminSheet.classList.contains('open')) closeAdmin();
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
// Start: show the last session's list at once (from this device), then what the server has stored
// (fast), then the full update with fresh feeds and sorting.
(async () => {
  const loginError = new URLSearchParams(location.search).get('login_error');
  if (loginError) { history.replaceState(null, '', '/'); forgetDevice(); return showLogin('signin', '', loginError); }
  snapshotSeen();
  const cachedConfig = cache.get('config'), cachedArticles = cache.get('articles');
  if (cachedConfig) {
    state.config = cachedConfig; syncAdminBtn();
    if (cachedArticles?.items) Object.assign(state, { items: cachedArticles.items, more: cachedArticles.more || {}, errors: cachedArticles.errors || [], pending: 0 });
    buildShell();
  }
  try {
    // Config and the stored articles side by side; then the full update (fetch + sort) in the background.
    const configReq = api('/api/config');
    const storedReq = configReq.then(() => api('/api/articles')).catch(() => null);
    const prevShell = state.config && JSON.stringify([views(), state.config.feeds.length > 0]);
    state.config = await configReq;
    checkUser(state.config);
    syncAdminBtn();
    cache.set('config', state.config);
    const synced = await pullState(); // other devices' seen/read
    synced.forEach((id) => shownSeen.add(id)); // only those: what you're seeing right now doesn't dim yet
    const stored = await storedReq;
    if (stored?.items) { mergeFirstPages(stored); Object.assign(state, { pending: 0, time: Date.now() }); }
    if (prevShell !== JSON.stringify([views(), state.config.feeds.length > 0])) buildShell();
    else { pages.forEach((p) => delete p.dataset.sig); renderAll(true); }
    loadFresh();
  } catch (e) {
    if (state.items) toast(`Offline: showing the last list. ${e.message}`);
    else if (!$('#login')) pager.innerHTML = `<section class="page"><div class="empty"><div class="big">⚠️</div>Can't reach the server.<br>${esc(e.message)}</div></section>`;
  }
})();
setInterval(() => { // keep relative times fresh
  document.querySelectorAll('.card time').forEach((t) => {
    const id = t.closest('.card').dataset.id;
    const it = findItem(id);
    if (it) t.textContent = ago(it.date);
  });
}, 60000);
/* ------------------------------ analytics (opt-in) ------------------------------ */
// Google Analytics only when configured (GA_MEASUREMENT_ID) and only after the visitor says yes. No user ids,
// no article data: page views of the app and the landing page.
(async () => {
  authInfo ||= await fetch('/api/auth/info').then((r) => r.json()).catch(() => ({}));
  fillBuild();
  const id = authInfo.ga;
  if (!id) return;
  const load = () => {
    const sc = document.createElement('script');
    sc.async = true; sc.src = `https://www.googletagmanager.com/gtag/js?id=${encodeURIComponent(id)}`;
    document.head.appendChild(sc);
    window.dataLayer = window.dataLayer || [];
    window.gtag = function () { dataLayer.push(arguments); };
    gtag('js', new Date());
    gtag('config', id, { anonymize_ip: true, page_path: $('#login') ? '/welcome' : '/app' });
  };
  let choice = null;
  try { choice = localStorage.getItem('analytics'); } catch {}
  if (choice === 'yes') return load();
  if (choice === 'no') return;
  document.body.insertAdjacentHTML('beforeend', `<div class="consent" id="consent">
    <p>May HouRSS count visits with Google Analytics? It sets cookies; nothing you read is sent. <a href="/privacy.html">Privacy</a></p>
    <div class="c-actions"><button class="btn ghost" data-c="no">No thanks</button><button class="btn" data-c="yes">OK</button></div></div>`);
  $('#consent').onclick = (e) => {
    const c = e.target.closest('[data-c]')?.dataset.c;
    if (!c) return;
    try { localStorage.setItem('analytics', c); } catch {}
    $('#consent').remove();
    if (c === 'yes') load();
  };
})();

if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
