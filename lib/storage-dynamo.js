// AWS storage: one DynamoDB table (pk + sk), with TTL so old data deletes itself.
//   config            pk="config"  sk="main"     data = JSON string
//   translations      pk="tr"      sk=<sha1>     v, ttl (48h)
//   seen / read ids   pk="seen"|"read" sk=<id>   ttl (3 days)
//   reactions         pk="reaction" sk=<id>       v ("up"|"down"), at, article snapshot (no TTL: kept forever)
// The AWS SDK v3 ships with the Lambda Node.js runtime; locally it's a devDependency.
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, PutCommand, DeleteCommand, BatchGetCommand, BatchWriteCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';

const TR_TTL_S = 48 * 3600;
const STATE_TTL_S = 3 * 86400;
const chunk = (arr, n) => Array.from({ length: Math.ceil(arr.length / n) }, (_, i) => arr.slice(i * n, i * n + n));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ttlIn = (s) => Math.floor(Date.now() / 1000) + s;

export function createDynamoStorage(table, { endpoint, region } = {}) {
  const db = DynamoDBDocumentClient.from(new DynamoDBClient({ ...(endpoint && { endpoint }), ...(region && { region }) }), {
    marshallOptions: { removeUndefinedValues: true },
  });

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
  async function batchPut(items) {
    for (const part of chunk(items, 25)) {
      let req = { [table]: part.map((Item) => ({ PutRequest: { Item } })) };
      for (let attempt = 0; req && Object.keys(req).length; attempt++) {
        const res = await db.send(new BatchWriteCommand({ RequestItems: req }));
        req = res.UnprocessedItems;
        if (req && Object.keys(req).length) await sleep(Math.min(1000, 50 * 2 ** attempt));
      }
    }
  }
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
  const queryIds = async (pk) => (await queryAll(pk, { expr: 'sk' })).map((it) => it.sk);

  return {
    kind: 'dynamodb',
    async getConfig() {
      const res = await db.send(new GetCommand({ TableName: table, Key: { pk: 'config', sk: 'main' }, ConsistentRead: true }));
      return res.Item ? JSON.parse(res.Item.data) : null;
    },
    async saveConfig(cfg) {
      await db.send(new PutCommand({ TableName: table, Item: { pk: 'config', sk: 'main', data: JSON.stringify(cfg) } }));
    },
    async getTranslations(keys) {
      const out = new Map();
      const now = Math.floor(Date.now() / 1000);
      // TTL deletion can lag; treat expired items as missing.
      for (const it of await batchGet([...new Set(keys)].map((k) => ({ pk: 'tr', sk: k })))) if (it.ttl > now) out.set(it.sk, it.v);
      return out;
    },
    async putTranslations(entries) {
      const ttl = ttlIn(TR_TTL_S);
      await batchPut(entries.map(([k, v]) => ({ pk: 'tr', sk: k, v, ttl })));
    },
    async getState() {
      const [seen, read] = await Promise.all([queryIds('seen'), queryIds('read')]);
      return { seen, read };
    },
    async addState({ seen = [], read = [] }) {
      const ttl = ttlIn(STATE_TTL_S);
      await batchPut([
        ...[...new Set(seen)].map((id) => ({ pk: 'seen', sk: id, ttl })),
        ...[...new Set(read)].map((id) => ({ pk: 'read', sk: id, ttl })),
      ]);
    },
    // Reactions: just id -> value for the UI; with full=true, every stored field.
    async getReactions(full = false) {
      const items = await queryAll('reaction', full ? null : { expr: 'sk, #v', names: { '#v': 'v' } });
      return items.map(({ pk, sk, ...rest }) => ({ id: sk, ...rest }));
    },
    async setReaction(id, value, article) {
      if (!value) return void (await db.send(new DeleteCommand({ TableName: table, Key: { pk: 'reaction', sk: id } })));
      await db.send(new PutCommand({ TableName: table, Item: { pk: 'reaction', sk: id, v: value, at: new Date().toISOString(), ...(article && { article }) } }));
    },
  };
}
