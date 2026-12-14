// AWS Lambda entry point (API Gateway HTTP API, payload v2 → this handler). Storage is DynamoDB (DYNAMO_TABLE).
// Top-level await runs once per container during the init phase, so warm requests skip it.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './lib/app.js';
import { createDynamoStorage } from './lib/storage-dynamo.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const app = await createApp({
  storage: createDynamoStorage(process.env.DYNAMO_TABLE),
  publicDir: path.join(ROOT, 'public'),
});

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
  const binary = Buffer.isBuffer(out.body) && !TEXT.test(type);
  return {
    statusCode: out.status,
    headers: out.headers,
    ...(out.cookies && { cookies: out.cookies }), // payload v2 takes Set-Cookie via this field
    body: binary ? out.body.toString('base64') : Buffer.isBuffer(out.body) ? out.body.toString('utf8') : out.body,
    isBase64Encoded: binary,
  };
}
