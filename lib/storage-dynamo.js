// AWS storage: two DynamoDB tables.
//
// Main table (pk + sk). Everything but the config expires by itself through TTL:
//   config            pk="config"  sk="main"          data = JSON string
//   articles          pk="art"     sk=<article id>    the last 24h: headline, English headline, section
//   body translations pk="tr"      sk=<sha1>          v (24h)
//   seen / read ids   pk="seen"|"read" sk=<id>        (24h)
//   OpenAI usage      pk="usage"   sk=<day>#<model>   input, cached, output token counters (40 days)
//
// Reactions table (pk + sk), no TTL: kept forever.
//   reaction          pk="reaction" sk=<id>        v ("up"|"down"), at   (small: loaded on every app start)
//   article copy      pk="article"  sk=<id>        full snapshot incl. body (only read with ?full)
// The AWS SDK v3 ships with the Lambda Node.js runtime; locally it's a devDependency.
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, PutCommand, DeleteCommand, BatchGetCommand, BatchWriteCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';

const DAY_S = 86400;
const USAGE_TTL_S = 40 * DAY_S;
const chunk = (arr, n) => Array.from({ length: Math.ceil(arr.length / n) }, (_, i) => arr.slice(i * n, i * n + n));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowS = () => Math.floor(Date.now() / 1000);
const ttlIn = (s) => nowS() + s;

export function createDynamoStorage(table, { endpoint, region, reactionsTable } = {}) {
  const db = DynamoDBDocumentClient.from(new DynamoDBClient({ ...(endpoint && { endpoint }), ...(region && { region }) }), {
    marshallOptions: { removeUndefinedValues: true },
  });
  const RT = reactionsTable || process.env.REACTIONS_TABLE || table; // without a second table, reactions share the main one

  // BatchGet/BatchWrite can return "unprocessed" leftovers under throttling; retry those with backoff.
  async function batchGet(keys) {
    const out = [];
    for (const part of chunk(keys, 100)) {
      let req = { [table]: { Keys: part } };
      for (let attempt = 0; req && Object.keys(req).length; attempt++) {
        const res = await db.send(new BatchGetCommand({ RequestItems: req }));
        out.push(...(res.Responses?.[table] || []));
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
  async function queryAll(pk, projection) {
    const items = [];
    let ExclusiveStartKey;
    do {
      const res = await db.send(new QueryCommand({
        TableName: table,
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
  const queryIds = async (pk) => (await queryAll(pk, { expr: 'sk, #t', names: { '#t': 'ttl' } })).filter(alive).map((it) => it.sk);
  const toArticle = ({ pk, sk, ttl, ...a }) => ({ id: sk, ...a });

  const queryTable = async (tableName, pk) => {
    const items = [];
    let ExclusiveStartKey;
    do {
      const res = await db.send(new QueryCommand({
        TableName: tableName, KeyConditionExpression: 'pk = :pk', ExpressionAttributeValues: { ':pk': pk }, ExclusiveStartKey,
      }));
      items.push(...(res.Items || []));
      ExclusiveStartKey = res.LastEvaluatedKey;
    } while (ExclusiveStartKey);
    return items;
  };

  // Reactions used to live in the main table; move them to their own table once.
  let migrated = RT === table ? Promise.resolve() : null;
  const migrate = () => (migrated ||= (async () => {
    const old = await queryAll('reaction');
    if (!old.length) return;
    await batchWrite(RT, old.map((Item) => ({ PutRequest: { Item } })));
    await batchWrite(table, old.map(({ sk }) => ({ DeleteRequest: { Key: { pk: 'reaction', sk } } })));
    console.log(`[storage] moved ${old.length} reactions to ${RT}`);
  })().catch((e) => { migrated = null; throw e; }));

  return {
    kind: 'dynamodb',
    async getConfig() {
      const res = await db.send(new GetCommand({ TableName: table, Key: { pk: 'config', sk: 'main' }, ConsistentRead: true }));
      return res.Item ? JSON.parse(res.Item.data) : null;
    },
    async saveConfig(cfg) {
      await db.send(new PutCommand({ TableName: table, Item: { pk: 'config', sk: 'main', data: JSON.stringify(cfg) } }));
    },

    // An article expires 24h after it was published.
    async getArticles() {
      return (await queryAll('art')).filter(alive).map(toArticle);
    },
    async getArticle(id) {
      const res = await db.send(new GetCommand({ TableName: table, Key: { pk: 'art', sk: id } }));
      return res.Item && alive(res.Item) ? toArticle(res.Item) : null;
    },
    async putArticles(list) {
      await batchPut(list.map(({ id, ...a }) => ({ pk: 'art', sk: id, ...a, ttl: Math.floor(a.date / 1000) + DAY_S })));
    },

    async getTranslations(keys) {
      const out = new Map();
      for (const it of await batchGet([...new Set(keys)].map((k) => ({ pk: 'tr', sk: k })))) if (alive(it)) out.set(it.sk, it.v);
      return out;
    },
    async putTranslations(entries) {
      const ttl = ttlIn(DAY_S);
      await batchPut(entries.map(([k, v]) => ({ pk: 'tr', sk: k, v, ttl })));
    },

    async getState() {
      const [seen, read] = await Promise.all([queryIds('seen'), queryIds('read')]);
      return { seen, read };
    },
    async addState({ seen = [], read = [] }) {
      const ttl = ttlIn(DAY_S);
      await batchPut([
        ...[...new Set(seen)].map((id) => ({ pk: 'seen', sk: id, ttl })),
        ...[...new Set(read)].map((id) => ({ pk: 'read', sk: id, ttl })),
      ]);
    },

    async addUsage(day, model, { input = 0, cached = 0, output = 0 }) {
      await db.send(new UpdateCommand({
        TableName: table,
        Key: { pk: 'usage', sk: `${day}#${model}` },
        UpdateExpression: 'ADD #i :i, #c :c, #o :o SET #t = :t',
        ExpressionAttributeNames: { '#i': 'input', '#c': 'cached', '#o': 'output', '#t': 'ttl' },
        ExpressionAttributeValues: { ':i': input, ':c': cached, ':o': output, ':t': ttlIn(USAGE_TTL_S) },
      }));
    },
    async getUsage() {
      return (await queryAll('usage')).filter(alive).map(({ sk, input, cached, output }) => {
        const [day, model] = sk.split('#');
        return { day, model, input, cached, output };
      });
    },

    // Reactions: just id -> value for the UI; with full=true, also the stored article copies.
    async getReactions(full = false) {
      await migrate();
      const [marks, copies] = await Promise.all([queryTable(RT, 'reaction'), full ? queryTable(RT, 'article') : []]);
      const article = new Map(copies.map((c) => [c.sk, c.article]));
      return marks.map(({ pk, sk, ...rest }) => (full ? { id: sk, ...rest, ...(article.has(sk) && { article: article.get(sk) }) } : { id: sk, v: rest.v }));
    },
    async setReaction(id, value, article) {
      await migrate();
      if (!value) {
        await batchWrite(RT, ['reaction', 'article'].map((pk) => ({ DeleteRequest: { Key: { pk, sk: id } } })));
        return;
      }
      await db.send(new PutCommand({ TableName: RT, Item: { pk: 'reaction', sk: id, v: value, at: new Date().toISOString() } }));
      if (article) await db.send(new PutCommand({ TableName: RT, Item: { pk: 'article', sk: id, article } }));
    },
  };
}
