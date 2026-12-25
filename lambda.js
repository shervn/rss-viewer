// AWS Lambda entry points: handler (API Gateway HTTP API, payload v2) and hourly (EventBridge schedule). Storage is DynamoDB (DYNAMO_TABLE).
// Top-level await runs once per container during the init phase, so warm requests skip it.
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { createApp } from './lib/app.js';
import { createDynamoStorage } from './lib/storage-dynamo.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const app = await createApp({
  storage: createDynamoStorage(process.env.DYNAMO_TABLE),
  publicDir: path.join(ROOT, 'public'),
});

// EventBridge schedule (every hour): refresh every source anyone follows, for everybody.
export async function hourly() {
  return app.refreshAll();
}

const TEXT = /^(text\/|application\/(json|xml|javascript|manifest\+json)|image\/svg)/;

export async function handler(event) {
  const http = event.requestContext?.http || {};
  const body = event.body ? (event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body) : '';
  const headers = event.headers || {};
  const out = await app.handle({
    method: http.method || 'GET',
    path: event.rawPath || '/',
    query: new URLSearchParams(event.rawQueryString || ''),
    headers,
    cookie: (event.cookies || []).join('; ') || headers.cookie || '',
    body,
    ip: http.sourceIp || '',
    secure: true, // API Gateway is HTTPS-only
  });

  const type = out.headers?.['Content-Type'] || '';
  // Gzip larger text responses (the article list is several hundred KB): less to download on a phone.
  const size = Buffer.byteLength(out.body || '');
  if (TEXT.test(type) && size > 8192 && /\bgzip\b/.test(headers['accept-encoding'] || '')) {
    return {
      statusCode: out.status,
      headers: { ...out.headers, 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' },
      ...(out.cookies && { cookies: out.cookies }),
      body: zlib.gzipSync(out.body).toString('base64'),
      isBase64Encoded: true,
    };
  }
  const binary = Buffer.isBuffer(out.body) && !TEXT.test(type);
  return {
    statusCode: out.status,
    headers: out.headers,
    ...(out.cookies && { cookies: out.cookies }), // payload v2 takes Set-Cookie via this field
    body: binary ? out.body.toString('base64') : Buffer.isBuffer(out.body) ? out.body.toString('utf8') : out.body,
    isBase64Encoded: binary,
  };
}
