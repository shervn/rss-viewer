// Local entry point: node:http in front of the platform-neutral app in lib/app.js.
// Storage: JSON files in DATA_DIR (default ./data), or DynamoDB when DYNAMO_TABLE is set.
import http from 'node:http';
import fss from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { createApp } from './lib/app.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));

// .env: KEY=VALUE lines. Real environment variables win; empty values mean "not set".
const envFile = path.join(ROOT, '.env');
if (fss.existsSync(envFile)) {
  for (const raw of fss.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const m = raw.trim().match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    const val = m[2].trim().replace(/^(['"])(.*)\1$/, '$2');
    if (val !== '' && !process.env[m[1]]) process.env[m[1]] = val;
  }
}

const PORT = Number(process.env.PORT) || 8787; // 3000 is often taken by Docker/WSL on Windows
const storage = process.env.DYNAMO_TABLE
  ? (await import('./lib/storage-dynamo.js')).createDynamoStorage(process.env.DYNAMO_TABLE, { endpoint: process.env.DYNAMO_ENDPOINT })
  : (await import('./lib/storage-file.js')).createFileStorage(path.resolve(ROOT, process.env.DATA_DIR || 'data'));
const app = await createApp({ storage, publicDir: path.join(ROOT, 'public') });

const readBody = (req) => new Promise((resolve, reject) => {
  let size = 0; const chunks = [];
  req.on('data', (c) => { size += c.length; if (size > 4e6) { reject(new Error('Body too large')); req.destroy(); } else chunks.push(c); });
  req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  req.on('error', reject);
});

// Same as the hourly Lambda on AWS: refresh every source anyone follows (first run a minute after start).
const hourly = () => app.refreshAll().catch((e) => console.error('[hourly]', e.message));
setTimeout(hourly, 60e3).unref();
setInterval(hourly, 3600e3).unref();

process.on('unhandledRejection', (e) => console.error('[unhandled]', e?.message || e));

http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://local');
    const out = await app.handle({
      method: req.method,
      path: url.pathname,
      query: url.searchParams,
      headers: req.headers,
      cookie: req.headers.cookie || '',
      body: req.method === 'GET' || req.method === 'HEAD' ? '' : await readBody(req),
      ip: req.headers['x-forwarded-for']?.split(',')[0].trim() || req.socket.remoteAddress,
      secure: req.headers['x-forwarded-proto'] === 'https' || !!req.socket.encrypted,
    });
    const headers = { ...out.headers, ...(out.cookies && { 'Set-Cookie': out.cookies }) };
    const gzip = /^(text\/|application\/json)/.test(out.headers?.['Content-Type'] || '') && Buffer.byteLength(out.body || '') > 8192
      && /\bgzip\b/.test(req.headers['accept-encoding'] || '');
    if (gzip) Object.assign(headers, { 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' });
    res.writeHead(out.status, headers);
    res.end(gzip ? zlib.gzipSync(out.body) : out.body);
  } catch (e) {
    console.error('[http]', e.message);
    if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Internal error' }));
  }
}).on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.error(`\nPort ${PORT} is already in use (another app, or the reader is already running).\nSet a different PORT in .env, e.g. PORT=8788, and run npm start again.\n`);
    process.exit(1);
  }
  throw e;
}).listen(PORT, '::', () => { // '::' = all IPv6 + IPv4 interfaces, so "localhost" works either way
  const lan = Object.values(os.networkInterfaces()).flat().find((i) => i?.family === 'IPv4' && !i.internal)?.address;
  console.log(`HouRSS running:\n  Local:   http://localhost:${PORT}\n  Network: ${lan ? `http://${lan}:${PORT}` : '(none)'}`);
  console.log(`Storage: ${storage.kind}${process.env.DYNAMO_TABLE ? ` (${process.env.DYNAMO_TABLE})` : ''}`);
  console.log(`AI: ${app.info.translation ? `enabled (${app.info.model}, sections by ${app.info.embedModel})` : 'DISABLED — no OPENAI_API_KEY found in .env'}`);
  console.log(app.info.accounts ? `Accounts: Cognito${app.info.google ? ' (email + Google)' : ' (email)'}` : 'Accounts: none (no COGNITO_USER_POOL_ID): single local user, no login');
});
