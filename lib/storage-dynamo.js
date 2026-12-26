// AWS storage: two DynamoDB tables (on-demand).
//
// Main table (pk + sk). Shared articles and caches expire by themselves through TTL:
//   articles          pk="art"            sk=<article id>   the last 24h, shared by every user: headline, English
//                                                           headline (tr), summary and the embedding (emb)
//   body translations pk="tr"             sk=<sha1>         v (24h)
//   article stamp     pk="meta"           sk="articles"     v: bumped on every article write
//   OpenAI usage      pk="usage"          sk=<day>#<model>  input, cached, output token counters (40 days)
//   … per user        pk="uusage"         sk=<user id>#<day>#<model>  the same, for the admin view (40 days)
//   accounts          pk="users"          sk=<user id>      email, lastSeen, feeds, sections, createdAt (permanent)
//   user config       pk="u#<user id>"    sk="config"       data = JSON string: sources and sections (permanent)
//   seen / read ids   pk="u#<user id>#seen"|"…#read"  sk=<article id>  (24h)
//
// Reactions table (pk + sk), no TTL: kept forever.
//   reaction          pk="u#<user id>"    sk=<article id>   v ("up"|"down"), at, userId, postId
//   post copy         pk="post#<id>"      sk="post"         full snapshot incl. body and embedding, stored once
//   GSI "byPost" (postId, userId) over the reaction items: who reacted to a post, and how.
// Undoing a reaction deletes the reaction item; the post copy stays (other people may have reacted to it).
//
// The AWS SDK v3 ships with the Lambda Node.js runtime; locally it's a devDependency.
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, PutCommand, DeleteCommand, BatchGetCommand, BatchWriteCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';

const DAY_S = 86400;
const USAGE_TTL_S = 40 * DAY_S;
const chunk = (arr, n) => Array.from({ length: Math.ceil(arr.length / n) }, (_, i) => arr.slice(i * n, i * n + n));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowS = () => Math.floor(Date.now() / 1000);
const ttlIn = (s) => nowS() + s;
const U = (uid) => `u#${uid}`;

export function createDynamoStorage(table, { endpoint, region, reactionsTable } = {}) {
  const db = DynamoDBDocumentClient.from(new DynamoDBClient({ ...(endpoint && { endpoint }), ...(region && { region }) }), {
    marshallOptions: { removeUndefinedValues: true },
  });
  const RT = reactionsTable || process.env.REACTIONS_TABLE || table;

  // BatchGet/BatchWrite can return "unprocessed" leftovers under throttling; retry those with backoff.
  async function batchGet(tableName, keys) {
    const out = [];
    for (const part of chunk(keys, 100)) {
      let req = { [tableName]: { Keys: part } };
      for (let attempt = 0; req && Object.keys(req).length; attempt++) {
        const res = await db.send(new BatchGetCommand({ RequestItems: req }));
        out.push(...(res.Responses?.[tableName] || []));
        req = res.UnprocessedKeys;
        if (req && Object.keys(req).length) await sleep(Math.min(1000, 50 * 2 ** attempt));
      }
    }
    return out;
  }
  async function batchWrite(tableName, requests) {
    for (const part of chunk(requests, 25)) {
      let req = { [tableName]: part };
      for (let attempt = 0; req && Object.keys(req).length; attempt++) {
        const res = await db.send(new BatchWriteCommand({ RequestItems: req }));
        req = res.UnprocessedItems;
        if (req && Object.keys(req).length) await sleep(Math.min(1000, 50 * 2 ** attempt));
      }
    }
  }
  const batchPut = (items) => batchWrite(table, items.map((Item) => ({ PutRequest: { Item } })));
  async function queryAll(tableName, pk, projection) {
    const items = [];
    let ExclusiveStartKey;
    do {
      const res = await db.send(new QueryCommand({
        TableName: tableName,
        KeyConditionExpression: 'pk = :pk',
        ExpressionAttributeValues: { ':pk': pk },
        ...(projection && { ProjectionExpression: projection.expr, ExpressionAttributeNames: projection.names }),
        ExclusiveStartKey,
      }));
      items.push(...(res.Items || []));
      ExclusiveStartKey = res.LastEvaluatedKey;
    } while (ExclusiveStartKey);
    return items;
  }
  // TTL deletion can lag by hours; treat expired items as gone.
  const alive = (it) => !it.ttl || it.ttl > nowS();
  const queryIds = async (pk) => (await queryAll(table, pk, { expr: 'sk, #t', names: { '#t': 'ttl' } })).filter(alive).map((it) => it.sk);
  const toArticle = ({ pk, sk, ttl, ...a }) => ({ id: sk, ...a });

  return {
    kind: 'dynamodb',

    /* ---- per user ---- */
    async getConfig(uid) {
      const res = await db.send(new GetCommand({ TableName: table, Key: { pk: U(uid), sk: 'config' }, ConsistentRead: true }));
      return res.Item ? JSON.parse(res.Item.data) : null;
    },
    async getConfigs(uids) {
      const items = await batchGet(table, uids.map((uid) => ({ pk: U(uid), sk: 'config' })));
      return items.map((it) => JSON.parse(it.data));
    },
    async saveConfig(uid, cfg) {
      await db.send(new PutCommand({ TableName: table, Item: { pk: U(uid), sk: 'config', data: JSON.stringify(cfg), at: new Date().toISOString() } }));
    },
    async getState(uid) {
      const [seen, read] = await Promise.all([queryIds(`${U(uid)}#seen`), queryIds(`${U(uid)}#read`)]);
      return { seen, read };
    },
    async addState(uid, { seen = [], read = [] }) {
      const ttl = ttlIn(DAY_S);
      await batchPut([
        ...[...new Set(seen)].map((id) => ({ pk: `${U(uid)}#seen`, sk: id, ttl })),
        ...[...new Set(read)].map((id) => ({ pk: `${U(uid)}#read`, sk: id, ttl })),
      ]);
    },

    /* ---- shared: the last 24h of articles (an article expires 24h after it was published) ---- */
    async getArticles() {
      return (await queryAll(table, 'art')).filter(alive).map(toArticle);
    },
    async getArticle(id) {
      const res = await db.send(new GetCommand({ TableName: table, Key: { pk: 'art', sk: id } }));
      return res.Item && alive(res.Item) ? toArticle(res.Item) : null;
    },
    async putArticles(list) {
      await batchPut(list.map(({ id, ...a }) => ({ pk: 'art', sk: id, ...a, ttl: Math.floor(a.date / 1000) + DAY_S })));
    },

    // Small cached values (e.g. the AWS cost report), as JSON.
    async getCache(key) {
      const res = await db.send(new GetCommand({ TableName: table, Key: { pk: 'cache', sk: key } }));
      return res.Item ? JSON.parse(res.Item.data) : null;
    },
    async putCache(key, value) {
      await db.send(new PutCommand({ TableName: table, Item: { pk: 'cache', sk: key, data: JSON.stringify(value), ttl: ttlIn(7 * DAY_S) } }));
    },

    // Version stamp of the article window: bumped on every write, so readers know when to re-read it.
    async getArticlesVersion() {
      const res = await db.send(new GetCommand({ TableName: table, Key: { pk: 'meta', sk: 'articles' }, ConsistentRead: true }));
      return res.Item?.v || 0;
    },
    async bumpArticlesVersion() {
      const res = await db.send(new UpdateCommand({
        TableName: table, Key: { pk: 'meta', sk: 'articles' }, UpdateExpression: 'ADD v :one',
        ExpressionAttributeValues: { ':one': 1 }, ReturnValues: 'UPDATED_NEW',
      }));
      return res.Attributes.v;
    },

    async getTranslations(keys) {
      const out = new Map();
      for (const it of await batchGet(table, [...new Set(keys)].map((k) => ({ pk: 'tr', sk: k })))) if (alive(it)) out.set(it.sk, it.v);
      return out;
    },
    async putTranslations(entries) {
      const ttl = ttlIn(DAY_S);
      await batchPut(entries.map(([k, v]) => ({ pk: 'tr', sk: k, v, ttl })));
    },

    async addUsage(day, model, { input = 0, cached = 0, output = 0 }, uid) {
      if (uid) await this.addUsageFor(uid, day, model, { input, cached, output });
      await db.send(new UpdateCommand({
        TableName: table,
        Key: { pk: 'usage', sk: `${day}#${model}` },
        UpdateExpression: 'ADD #i :i, #c :c, #o :o SET #t = :t',
        ExpressionAttributeNames: { '#i': 'input', '#c': 'cached', '#o': 'output', '#t': 'ttl' },
        ExpressionAttributeValues: { ':i': input, ':c': cached, ':o': output, ':t': ttlIn(USAGE_TTL_S) },
      }));
    },
    async addUsageFor(uid, day, model, t) {
      await db.send(new UpdateCommand({
        TableName: table,
        Key: { pk: 'uusage', sk: `${uid}#${day}#${model}` },
        UpdateExpression: 'ADD #i :i, #c :c, #o :o SET #t = :t',
        ExpressionAttributeNames: { '#i': 'input', '#c': 'cached', '#o': 'output', '#t': 'ttl' },
        ExpressionAttributeValues: { ':i': t.input || 0, ':c': t.cached || 0, ':o': t.output || 0, ':t': ttlIn(USAGE_TTL_S) },
      }));
    },
    async getUserUsage() {
      return (await queryAll(table, 'uusage')).filter(alive).map(({ sk, input, cached, output }) => {
        const [uid, day, model] = sk.split('#');
        return { uid, day, model, input, cached, output };
      });
    },
    async touchUser(uid, fields) {
      const set = Object.entries(fields).filter(([, v]) => v !== undefined);
      await db.send(new UpdateCommand({
        TableName: table,
        Key: { pk: 'users', sk: uid },
        UpdateExpression: `SET ${set.map((_, i) => `#f${i} = :v${i}`).join(', ')}${set.length ? ', ' : ''}createdAt = if_not_exists(createdAt, :now)`,
        ExpressionAttributeNames: Object.fromEntries(set.map(([k], i) => [`#f${i}`, k])),
        ExpressionAttributeValues: { ...Object.fromEntries(set.map(([, v], i) => [`:v${i}`, v])), ':now': new Date().toISOString() },
      }));
    },
    async listUsers() {
      return (await queryAll(table, 'users')).map(({ pk, sk, ...u }) => ({ id: sk, ...u }));
    },
    async getUsage() {
      return (await queryAll(table, 'usage')).filter(alive).map(({ sk, input, cached, output }) => {
        const [day, model] = sk.split('#');
        return { day, model, input, cached, output };
      });
    },

    /* ---- reactions (permanent): id -> value for the UI; with full=true, also the stored post copies ---- */
    async getReactions(uid, full = false) {
      const marks = await queryAll(RT, U(uid));
      const posts = full ? await batchGet(RT, marks.map((m) => ({ pk: `post#${m.sk}`, sk: 'post' }))) : [];
      const post = new Map(posts.map((p) => [p.pk.slice(5), p.article]));
      return marks.map((m) => (full ? { id: m.sk, v: m.v, at: m.at, ...(post.has(m.sk) && { article: post.get(m.sk) }) } : { id: m.sk, v: m.v }));
    },
    async setReaction(uid, id, value, article) {
      if (!value) {
        await db.send(new DeleteCommand({ TableName: RT, Key: { pk: U(uid), sk: id } }));
        return;
      }
      await db.send(new PutCommand({ TableName: RT, Item: { pk: U(uid), sk: id, v: value, at: new Date().toISOString(), userId: uid, postId: id } }));
      // The first copy of a post wins: it was taken while the article was still complete on the server.
      if (article) {
        await db.send(new PutCommand({
          TableName: RT, Item: { pk: `post#${id}`, sk: 'post', article, at: new Date().toISOString() },
          ConditionExpression: 'attribute_not_exists(pk)',
        })).catch((e) => { if (e.name !== 'ConditionalCheckFailedException') throw e; });
      }
    },
  };
}
