// Accounts: AWS Cognito (email + password, or Google through Cognito's hosted OAuth endpoint).
//
// The browser never holds Cognito tokens. The server talks to Cognito, and once Cognito has said who
// someone is, it issues its own signed session cookie: base64url({ sub, email, exp }).hmac.
//
// Email + password uses Cognito's public user-pool API (InitiateAuth, SignUp, ...). Those calls need no
// AWS credentials, only the app client id, so they're plain HTTPS requests here (no SDK).
// Google goes through Cognito's /oauth2/authorize with identity_provider=Google, using PKCE.
//
// Without COGNITO_USER_POOL_ID (local runs) there are no accounts: everyone is the one user "local".
import crypto from 'node:crypto';

const COOKIE = 'hourss_session';
const OAUTH_COOKIE = 'hourss_oauth';
const SESSION_DAYS = 90;

const b64url = (buf) => Buffer.from(buf).toString('base64url');
const fromB64url = (s) => Buffer.from(s, 'base64url').toString('utf8');
const httpError = (status, message) => Object.assign(new Error(message), { status });

// Cognito error codes → messages a person can act on.
const MESSAGES = {
  NotAuthorizedException: 'Wrong email or password',
  UserNotFoundException: 'Wrong email or password',
  UserNotConfirmedException: 'Please confirm your email first',
  UsernameExistsException: 'There is already an account with this email',
  CodeMismatchException: 'That code is not right',
  ExpiredCodeException: 'That code has expired. Ask for a new one',
  InvalidPasswordException: 'Password too weak: at least 8 characters with upper and lower case letters and a number',
  InvalidParameterException: 'Please check what you entered',
  LimitExceededException: 'Too many attempts. Try again in a few minutes',
  TooManyRequestsException: 'Too many attempts. Try again in a few minutes',
  TooManyFailedAttemptsException: 'Too many attempts. Try again in a few minutes',
  PasswordResetRequiredException: 'Please reset your password (Forgot password)',
};

export function createAuth(env = process.env) {
  const POOL_ID = env.COGNITO_USER_POOL_ID || '';
  const CLIENT_ID = env.COGNITO_CLIENT_ID || '';
  const DOMAIN = (env.COGNITO_DOMAIN || '').replace(/\/+$/, ''); // https://<prefix>.auth.<region>.amazoncognito.com
  const REGION = env.COGNITO_REGION || POOL_ID.split('_')[0] || env.AWS_REGION || '';
  const GOOGLE = /^(1|true|yes)$/i.test(env.GOOGLE_LOGIN || '') && !!DOMAIN;
  const enabled = !!(POOL_ID && CLIENT_ID);
  const SECRET = env.SESSION_SECRET || '';
  if (enabled && SECRET.length < 32) throw new Error('SESSION_SECRET must be at least 32 characters when Cognito is configured');

  // Who may use the app: comma-separated emails and/or "@domain.com". Empty = anyone who can sign up.
  const allowed = (env.ALLOWED_EMAILS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  const admins = new Set((env.ADMIN_EMAILS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean));
  const isAllowed = (email) => !allowed.length || allowed.some((a) => (a.startsWith('@') ? email.endsWith(a) : email === a));

  /* ---------- session cookie ---------- */
  const sign = (payload) => crypto.createHmac('sha256', SECRET).update(payload).digest('base64url');
  function makeSession(req, { sub, email }) {
    const exp = Date.now() + SESSION_DAYS * 86400e3;
    const payload = b64url(JSON.stringify({ sub, email, exp }));
    return cookie(req, COOKIE, `${payload}.${sign(payload)}`, SESSION_DAYS * 86400);
  }
  const cookie = (req, name, value, maxAge, path = '/') =>
    `${name}=${value}; Path=${path}; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${req.secure ? '; Secure' : ''}`;
  const readCookie = (req, name) => (req.cookie || '').match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`))?.[1] || '';

  function userOf(req) {
    if (!enabled) return { id: 'local', email: 'local', admin: true };
    const [payload, sig] = readCookie(req, COOKIE).split('.');
    if (!payload || !sig) return null;
    const want = Buffer.from(sign(payload)), got = Buffer.from(sig);
    if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) return null;
    try {
      const { sub, email, exp } = JSON.parse(fromB64url(payload));
      if (!sub || !(exp > Date.now())) return null;
      return { id: sub, email, admin: admins.has(String(email).toLowerCase()) };
    } catch { return null; }
  }

  // The id token came straight from Cognito over TLS (InitiateAuth or the token endpoint), so its claims
  // can be read without checking the signature (OIDC Core 3.1.3.7).
  function sessionFromIdToken(req, idToken) {
    const claims = JSON.parse(fromB64url(String(idToken).split('.')[1] || ''));
    const email = String(claims.email || '').toLowerCase();
    if (!claims.sub) throw httpError(401, 'Login failed');
    if (!isAllowed(email)) throw httpError(403, 'This account is not allowed to use HouRSS here. Ask the owner.');
    return makeSession(req, { sub: claims.sub, email });
  }

  /* ---------- Cognito user-pool API (public, unsigned) ---------- */
  async function cognito(action, body) {
    const res = await fetch(`https://cognito-idp.${REGION}.amazonaws.com/`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-amz-json-1.1', 'X-Amz-Target': `AWSCognitoIdentityProviderService.${action}` },
      body: JSON.stringify({ ClientId: CLIENT_ID, ...body }),
      signal: AbortSignal.timeout(10000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const code = String(data.__type || '').split('#').pop();
      if (!MESSAGES[code]) console.warn(`[cognito] ${action}: ${code} ${data.message || ''}`);
      throw httpError(res.status >= 500 ? 502 : 400, MESSAGES[code] || data.message || 'Login failed');
    }
    return data;
  }

  const failures = new Map(); // ip -> { n, until }
  function throttle(req) {
    const f = failures.get(req.ip);
    if (f && f.n >= 10 && Date.now() < f.until) throw httpError(429, 'Too many attempts. Try again in a few minutes');
    return () => failures.set(req.ip, { n: (f && Date.now() < f.until ? f.n : 0) + 1, until: Date.now() + 15 * 60e3 });
  }

  const field = (v, max = 200) => String(v ?? '').trim().slice(0, max);
  const emailOf = (b) => {
    const e = field(b.email).toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) throw httpError(400, 'Please enter a valid email');
    return e;
  };

  /* ---------- Google via Cognito hosted OAuth (authorization code + PKCE) ---------- */
  const baseUrl = (req) => (env.APP_URL || `${req.secure ? 'https' : 'http'}://${req.headers.host}`).replace(/\/+$/, '');

  // Public routes (no session needed). Each returns { body } or { redirect }, optionally with cookies.
  const routes = {
    // Also tells the page whether Google Analytics is configured (it loads only after the visitor agrees).
    'GET /api/auth/info': async (req) => ({ body: { accounts: enabled, google: GOOGLE, user: userOf(req), ga: /^G-[A-Z0-9]+$/.test(env.GA_MEASUREMENT_ID || '') ? env.GA_MEASUREMENT_ID : null, build: /^[0-9a-f]{7,40}$/.test(env.BUILD_SHA || '') ? env.BUILD_SHA : null } }),

    'POST /api/auth/login': async (req, b) => {
      const fail = throttle(req);
      try {
        const out = await cognito('InitiateAuth', {
          AuthFlow: 'USER_PASSWORD_AUTH', AuthParameters: { USERNAME: emailOf(b), PASSWORD: field(b.password, 256) },
        });
        if (!out.AuthenticationResult?.IdToken) throw httpError(400, 'Please reset your password (Forgot password)'); // e.g. NEW_PASSWORD_REQUIRED
        failures.delete(req.ip);
        return { body: { ok: true }, cookies: [sessionFromIdToken(req, out.AuthenticationResult.IdToken)] };
      } catch (e) { if (e.status === 400) fail(); throw e; }
    },
    'POST /api/auth/signup': async (req, b) => {
      const email = emailOf(b);
      if (!isAllowed(email)) throw httpError(403, 'This email is not allowed to sign up here. Ask the owner.');
      const out = await cognito('SignUp', { Username: email, Password: field(b.password, 256), UserAttributes: [{ Name: 'email', Value: email }] });
      return { body: { ok: true, confirm: !out.UserConfirmed } };
    },
    'POST /api/auth/confirm': async (req, b) => {
      const fail = throttle(req);
      try { await cognito('ConfirmSignUp', { Username: emailOf(b), ConfirmationCode: field(b.code, 20) }); } catch (e) { fail(); throw e; }
      return { body: { ok: true } };
    },
    'POST /api/auth/resend': async (req, b) => {
      await cognito('ResendConfirmationCode', { Username: emailOf(b) });
      return { body: { ok: true } };
    },
    'POST /api/auth/forgot': async (req, b) => {
      await cognito('ForgotPassword', { Username: emailOf(b) });
      return { body: { ok: true } };
    },
    'POST /api/auth/reset': async (req, b) => {
      const fail = throttle(req);
      try {
        await cognito('ConfirmForgotPassword', { Username: emailOf(b), ConfirmationCode: field(b.code, 20), Password: field(b.password, 256) });
      } catch (e) { fail(); throw e; }
      return { body: { ok: true } };
    },
    'POST /api/logout': async (req) => ({ body: { ok: true }, cookies: [cookie(req, COOKIE, '', 0)] }),

    'GET /auth/google': async (req) => {
      if (!GOOGLE) throw httpError(404, 'Google login is not set up');
      const state = b64url(crypto.randomBytes(16));
      const verifier = b64url(crypto.randomBytes(32));
      const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
      const q = new URLSearchParams({
        response_type: 'code', client_id: CLIENT_ID, redirect_uri: `${baseUrl(req)}/auth/callback`,
        identity_provider: 'Google', scope: 'openid email profile', state, code_challenge: challenge, code_challenge_method: 'S256',
      });
      return { redirect: `${DOMAIN}/oauth2/authorize?${q}`, cookies: [cookie(req, OAUTH_COOKIE, `${state}.${verifier}`, 600, '/auth')] };
    },
    'GET /auth/callback': async (req) => {
      const clear = cookie(req, OAUTH_COOKIE, '', 0, '/auth');
      const back = (msg) => ({ redirect: `/?login_error=${encodeURIComponent(msg)}`, cookies: [clear] });
      const [state, verifier] = readCookie(req, OAUTH_COOKIE).split('.');
      if (req.query.get('error')) return back(req.query.get('error_description') || 'Google login was cancelled');
      if (!state || state !== req.query.get('state') || !req.query.get('code')) return back('Login expired. Please try again');
      const res = await fetch(`${DOMAIN}/oauth2/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code', client_id: CLIENT_ID, code: req.query.get('code'),
          redirect_uri: `${baseUrl(req)}/auth/callback`, code_verifier: verifier,
        }),
        signal: AbortSignal.timeout(10000),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.id_token) { console.warn('[auth] token exchange:', res.status, data.error); return back('Google login failed'); }
      try {
        return { redirect: '/', cookies: [clear, sessionFromIdToken(req, data.id_token)] };
      } catch (e) { return back(e.message); }
    },
  };

  // "Delete my account": remove the Cognito user (found by its id; Google users have a generated username).
  async function deleteAccount(sub) {
    if (!enabled) return;
    const { CognitoIdentityProviderClient, ListUsersCommand, AdminDeleteUserCommand } = await import('@aws-sdk/client-cognito-identity-provider');
    const c = new CognitoIdentityProviderClient({ region: REGION });
    const found = await c.send(new ListUsersCommand({ UserPoolId: POOL_ID, Filter: `sub = "${String(sub).replace(/"/g, '')}"`, Limit: 1 }));
    const username = found.Users?.[0]?.Username;
    if (username) await c.send(new AdminDeleteUserCommand({ UserPoolId: POOL_ID, Username: username }));
  }
  const signOutCookie = (req) => cookie(req, COOKIE, '', 0);

  return { enabled, google: GOOGLE, userOf, routes, deleteAccount, signOutCookie };
}
