// Run: npm test (through vite-node)
/* eslint-env node */
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  claimNextWebhookJob,
  drainWebhookQueue,
  enqueueWebhookJob,
  extractWebhookMeta,
  flushBackgroundTasks,
  getShopRuleSummary,
  ingestProductWebhook,
  invalidateShopRuleCache,
  invalidateShopWebhookJobs,
  productPayloadFingerprint,
  recordProductSyncStates,
  recoverStaleLocks,
  requeueFailedJobs,
  retryDelayMs,
  sanitizeError,
  scheduleBackgroundTask,
  scheduleQueueDrain,
  shouldSuppressProductWebhook,
  WEBHOOK_STATUS,
  webhookErrorResponse,
} from "./webhook-queue.server.js";

/**
 * In-memory PostgreSQL-like mock DB wrapped in a strict 3-connection semaphore
 * (mirroring Prisma's connection_limit=3 & pool_timeout behavior on 1-vCPU Vercel containers).
 */
function createPooledMockDb({ connectionLimit = 3, poolTimeoutMs = 1500, queryLatencyMs = 4 } = {}) {
  let activeConns = 0;
  let peakConns = 0;
  let poolTimeouts = 0;
  const waiters = [];

  async function withConnection(fn) {
    if (activeConns >= connectionLimit) {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const idx = waiters.indexOf(entry);
          if (idx !== -1) waiters.splice(idx, 1);
          poolTimeouts += 1;
          const err = new Error(`Timed out fetching a new connection from the connection pool. (connection limit: ${connectionLimit})`);
          err.code = "P2024";
          reject(err);
        }, poolTimeoutMs);
        const entry = {
          resolve: () => {
            clearTimeout(timer);
            resolve();
          },
        };
        waiters.push(entry);
      });
    }
    activeConns += 1;
    if (activeConns > peakConns) peakConns = activeConns;
    try {
      if (queryLatencyMs > 0) await new Promise((r) => setTimeout(r, queryLatencyMs));
      return await fn();
    } finally {
      activeConns -= 1;
      const next = waiters.shift();
      if (next) next.resolve();
    }
  }

  const state = {
    jobs: [],
    syncStates: new Map(), // `${shop}::${productId}` -> row
    eventStates: new Map(), // shop -> row
    optionSets: [],
  };

  const matchWhere = (row, where = {}) => {
    for (const [k, v] of Object.entries(where)) {
      if (v === undefined) continue;
      if (v && typeof v === "object" && !(v instanceof Date)) {
        if ("in" in v && !v.in.includes(row[k])) return false;
        if ("lt" in v && !(row[k] && new Date(row[k]) < new Date(v.lt))) return false;
        if ("lte" in v && !(row[k] && new Date(row[k]) <= new Date(v.lte))) return false;
        if ("gt" in v && !(row[k] && new Date(row[k]) > new Date(v.gt))) return false;
        if ("gte" in v && !(row[k] && new Date(row[k]) >= new Date(v.gte))) return false;
      } else if (row[k] !== v) {
        return false;
      }
    }
    return true;
  };

  // Serialize atomic claim operations just like PostgreSQL pg_advisory_xact_lock.
  let claimLock = Promise.resolve();
  const serializeClaim = (fn) => {
    const run = claimLock.then(fn, fn);
    claimLock = run.catch(() => {});
    return run;
  };

  const db = {
    state,
    stats: () => ({ peakConns, poolTimeouts, activeConns }),
    optionSet: {
      findMany: ({ where } = {}) =>
        withConnection(() => state.optionSets.filter((s) => matchWhere(s, where))),
    },
    productSyncState: {
      findUnique: ({ where }) =>
        withConnection(() => state.syncStates.get(`${where.shop_productId.shop}::${where.shop_productId.productId}`) ?? null),
      upsert: ({ where, create, update }) =>
        withConnection(() => {
          const key = `${where.shop_productId.shop}::${where.shop_productId.productId}`;
          const prev = state.syncStates.get(key);
          const next = prev ? { ...prev, ...update } : { ...create };
          state.syncStates.set(key, next);
          return next;
        }),
      deleteMany: ({ where } = {}) =>
        withConnection(() => {
          let count = 0;
          for (const [k, row] of state.syncStates.entries()) {
            if (matchWhere(row, where)) {
              state.syncStates.delete(k);
              count += 1;
            }
          }
          return { count };
        }),
    },
    shopEventState: {
      findUnique: ({ where }) => withConnection(() => state.eventStates.get(where.shop) ?? null),
      upsert: ({ where, create, update }) =>
        withConnection(() => {
          const prev = state.eventStates.get(where.shop);
          const next = prev ? { ...prev, ...update } : { ...create };
          state.eventStates.set(where.shop, next);
          return next;
        }),
      deleteMany: ({ where } = {}) =>
        withConnection(() => {
          const had = state.eventStates.delete(where.shop);
          return { count: had ? 1 : 0 };
        }),
    },
    webhookJob: {
      create: ({ data }) =>
        withConnection(() => {
          if (state.jobs.some((j) => j.webhookId === data.webhookId)) {
            const err = new Error("Unique constraint failed on the fields: (`webhookId`)");
            err.code = "P2002";
            throw err;
          }
          const now = new Date();
          const row = {
            id: `job_${randomUUID().slice(0, 8)}`,
            attempts: 0,
            maxAttempts: 5,
            lockedAt: null,
            lockedBy: null,
            completedAt: null,
            lastError: null,
            createdAt: now,
            updatedAt: now,
            ...data,
          };
          state.jobs.push(row);
          return { ...row };
        }),
      count: ({ where } = {}) =>
        withConnection(() => state.jobs.filter((j) => matchWhere(j, where)).length),
      findMany: ({ where, orderBy, take } = {}) =>
        withConnection(() => {
          let rows = state.jobs.filter((j) => matchWhere(j, where));
          if (Array.isArray(orderBy)) {
            rows = [...rows].sort((a, b) => {
              for (const rule of orderBy) {
                const [field, dir] = Object.entries(rule)[0];
                const av = a[field] instanceof Date ? a[field].getTime() : a[field];
                const bv = b[field] instanceof Date ? b[field].getTime() : b[field];
                if (av !== bv) return dir === "desc" ? bv - av : av - bv;
              }
              return 0;
            });
          }
          if (take) rows = rows.slice(0, take);
          return rows.map((r) => ({ ...r }));
        }),
      findFirst: async (args) => (await db.webhookJob.findMany({ ...args, take: 1 }))[0] ?? null,
      update: ({ where, data }) =>
        withConnection(() => {
          const row = state.jobs.find((j) => j.id === where.id);
          if (!row) throw new Error(`Job ${where.id} not found`);
          Object.assign(row, data, { updatedAt: new Date() });
          return { ...row };
        }),
      updateMany: ({ where, data }) =>
        withConnection(() => {
          let count = 0;
          for (const row of state.jobs) {
            if (matchWhere(row, where)) {
              Object.assign(row, data, { updatedAt: new Date() });
              count += 1;
            }
          }
          return { count };
        }),
      deleteMany: ({ where } = {}) =>
        withConnection(() => {
          const before = state.jobs.length;
          state.jobs = state.jobs.filter((j) => !matchWhere(j, where));
          return { count: before - state.jobs.length };
        }),
    },
    serializeClaim,
  };
  return db;
}

test("50 concurrent webhook bursts under a 3-connection pool complete under 5s with 0 P2024 and coalesce duplicates", async () => {
  const db = createPooledMockDb({ connectionLimit: 3, poolTimeoutMs: 2000, queryLatencyMs: 2 });
  const shop = "burst-shop.myshopify.com";
  const baseTime = Date.now();

  // Simulate 50 concurrent webhooks across 5 products (10 rapid updates per product)
  const started = Date.now();
  const enqueueResults = await Promise.all(
    Array.from({ length: 50 }, (_, i) => {
      const productNum = (i % 5) + 1;
      const req = {
        headers: new Headers({
          "X-Shopify-Webhook-Id": `wh-burst-${i}`,
          "X-Shopify-Triggered-At": new Date(baseTime + i * 10).toISOString(),
        }),
      };
      const payload = { id: productNum, admin_graphql_api_id: `gid://shopify/Product/${productNum}` };
      const meta = extractWebhookMeta(req, { shop, topic: "PRODUCTS_UPDATE", payload });
      return enqueueWebhookJob({ ...meta, shop, topic: "PRODUCTS_UPDATE", payload }, db);
    }),
  );
  const enqueueDuration = Date.now() - started;

  assert.equal(enqueueResults.filter((r) => r.enqueued).length, 50);
  assert.equal(db.stats().poolTimeouts, 0, "zero P2024 timeouts under 50 concurrent webhook enqueues");
  assert.ok(enqueueDuration < 5000, `50 concurrent webhook enqueues took ${enqueueDuration}ms (< 5000ms)`);

  // Drain queue: 50 pending jobs across 5 products must coalesce into exactly 5 executions!
  const executed = [];
  const summary = await drainWebhookQueue({
    db,
    maxJobs: 20,
    maxConcurrency: 2,
    processJob: async (job) => {
      executed.push({ resourceId: job.resourceId, webhookId: job.webhookId });
      return { completed: true };
    },
  });

  assert.equal(executed.length, 5, "10 rapid updates per product should coalesce into 1 execution per product");
  assert.equal(summary.completed, 5);
  assert.equal(db.state.jobs.every((j) => j.status === WEBHOOK_STATUS.COMPLETED), true);
  // Each executed job must be the latest webhook for that product (indices 45..49)
  const executedIds = new Set(executed.map((e) => e.webhookId));
  for (const id of ["wh-burst-45", "wh-burst-46", "wh-burst-47", "wh-burst-48", "wh-burst-49"]) {
    assert.ok(executedIds.has(id), `expected latest burst webhook ${id} to win coalescing`);
  }
});

test("duplicate X-Shopify-Webhook-Id deliveries are idempotently deduplicated", async () => {
  const db = createPooledMockDb();
  const input = {
    webhookId: "wh-dup-123",
    shop: "dup-shop.myshopify.com",
    topic: "PRODUCTS_UPDATE",
    resourceId: "gid://shopify/Product/7",
    dedupeKey: "dup-shop.myshopify.com:PRODUCT_SYNC:gid://shopify/Product/7",
    eventTimestamp: new Date(),
    payload: { id: 7 },
  };
  const first = await enqueueWebhookJob(input, db);
  const second = await enqueueWebhookJob(input, db);
  assert.equal(first.enqueued, true);
  assert.equal(second.enqueued, false);
  assert.equal(second.duplicate, true);
  assert.equal(db.state.jobs.length, 1);
});

test("self-generated metafield updates are suppressed while real merchant edits are processed", async () => {
  const db = createPooledMockDb();
  const shop = "loop-shop.myshopify.com";
  db.state.optionSets = [
    { id: "set1", shop, status: "ACTIVE", rules: { mode: "match", match: "all", conditions: [{ field: "tag", op: "is", value: "engraving" }] } },
  ];

  // App syncs product (GraphQL Product shape)
  await recordProductSyncStates(
    shop,
    [{ id: "gid://shopify/Product/42", tags: ["Gold", "Engraving"], vendor: "Acme", productType: "Rings", status: "ACTIVE" }],
    db,
  );

  // Echo webhook arrives (REST webhook payload shape: comma-separated tags, lowercase status, product_type)
  const echoPayload = {
    id: 42,
    admin_graphql_api_id: "gid://shopify/Product/42",
    tags: "engraving, gold",
    vendor: "Acme ",
    product_type: "Rings",
    status: "active",
  };
  assert.equal(
    productPayloadFingerprint({ tags: ["Gold", "Engraving"], vendor: "Acme", productType: "Rings", status: "ACTIVE" }),
    productPayloadFingerprint(echoPayload),
  );
  const echoCheck = await shouldSuppressProductWebhook(shop, echoPayload, new Date(), db);
  assert.deepEqual(echoCheck, { suppress: true, reason: "self_sync_echo" });

  // Merchant edits tags -> fingerprint changes -> MUST NOT be suppressed
  const editedPayload = { ...echoPayload, tags: "engraving, gold, sale" };
  const editCheck = await shouldSuppressProductWebhook(shop, editedPayload, new Date(), db);
  assert.deepEqual(editCheck, { suppress: false });

  // Manual-only shop -> suppressed with no_rule_sets (invalidate cache as admin save does)
  db.state.optionSets = [{ id: "set2", shop, status: "ACTIVE", rules: { mode: "manual", match: "all", conditions: [] } }];
  invalidateShopRuleCache(shop);
  const manualCheck = await shouldSuppressProductWebhook(shop, editedPayload, new Date(), db);
  assert.deepEqual(manualCheck, { suppress: true, reason: "no_rule_sets" });
});

test("exponential retry, dead-letter FAILED state, failed-job recovery, and stale-lock recovery work cleanly", async () => {
  const db = createPooledMockDb();
  const shop = "retry-shop.myshopify.com";
  assert.equal(retryDelayMs(1), 5000);
  assert.equal(retryDelayMs(2), 10000);
  assert.equal(retryDelayMs(3), 20000);

  await enqueueWebhookJob(
    {
      webhookId: "wh-fail-1",
      shop,
      topic: "PRODUCTS_UPDATE",
      resourceId: "gid://shopify/Product/9",
      dedupeKey: `${shop}:PRODUCT_SYNC:gid://shopify/Product/9`,
      eventTimestamp: new Date(),
      payload: { id: 9 },
      maxAttempts: 2,
    },
    db,
  );

  // Attempt 1 fails -> transitions back to PENDING with backoff
  const run1 = await drainWebhookQueue({
    db,
    maxJobs: 1,
    processJob: async () => {
      throw new Error("Shopify 503 with shpat_secret123");
    },
  });
  assert.equal(run1.retried, 1);
  assert.equal(db.state.jobs[0].status, WEBHOOK_STATUS.PENDING);
  assert.equal(db.state.jobs[0].attempts, 1);
  assert.ok(!db.state.jobs[0].lastError.includes("shpat_secret123"), "tokens must be redacted in lastError");

  // Make available now and fail attempt 2 -> transitions to FAILED (dead letter)
  db.state.jobs[0].availableAt = new Date(Date.now() - 1000);
  const run2 = await drainWebhookQueue({
    db,
    maxJobs: 1,
    processJob: async () => {
      throw new Error("Persistent failure");
    },
  });
  assert.equal(run2.failed, 1);
  assert.equal(db.state.jobs[0].status, WEBHOOK_STATUS.FAILED);

  // Failed-job recovery requeues it cleanly
  const requeued = await requeueFailedJobs({ shop }, db);
  assert.equal(requeued, 1);
  assert.equal(db.state.jobs[0].status, WEBHOOK_STATUS.PENDING);
  assert.equal(db.state.jobs[0].attempts, 0);

  // Stale-lock recovery rescues crashed worker jobs
  db.state.jobs[0].status = WEBHOOK_STATUS.PROCESSING;
  db.state.jobs[0].attempts = 1;
  db.state.jobs[0].lockedAt = new Date(Date.now() - 120_000);
  db.state.jobs[0].lockedBy = "dead-worker";
  const recovered = await recoverStaleLocks({ staleLockMs: 90_000 }, db);
  assert.deepEqual(recovered, { requeued: 1, failed: 0 });
  assert.equal(db.state.jobs[0].status, WEBHOOK_STATUS.PENDING);
  assert.equal(db.state.jobs[0].lockedAt, null);
});

test("uninstall and shop/redact cancel/delete queued jobs and reject stale pre-uninstall events", async () => {
  const db = createPooledMockDb();
  const shop = "leaving-shop.myshopify.com";
  const t1 = new Date("2026-12-05T00:00:00Z");
  const tUninstall = new Date("2026-12-05T00:05:00Z");
  const tLateStale = new Date("2026-12-05T00:04:00Z");

  await enqueueWebhookJob(
    { webhookId: "wh-pre-1", shop, topic: "PRODUCTS_UPDATE", resourceId: "gid://shopify/Product/1", dedupeKey: `${shop}:PRODUCT_SYNC:1`, eventTimestamp: t1, payload: {} },
    db,
  );
  await invalidateShopWebhookJobs(shop, { uninstalledAt: tUninstall, eraseAll: false }, db);

  assert.equal(db.state.jobs[0].status, WEBHOOK_STATUS.CANCELLED);

  // A delayed pre-uninstall webhook arriving later is rejected as stale
  const staleRes = await enqueueWebhookJob(
    { webhookId: "wh-late-1", shop, topic: "PRODUCTS_UPDATE", resourceId: "gid://shopify/Product/1", dedupeKey: `${shop}:PRODUCT_SYNC:1`, eventTimestamp: tLateStale, payload: {} },
    db,
  );
  assert.equal(staleRes.enqueued, false);
  assert.equal(staleRes.reason, "stale_pre_uninstall");

  // shop/redact erases all rows for the shop completely
  await invalidateShopWebhookJobs(shop, { eraseAll: true }, db);
  assert.equal(db.state.jobs.length, 0);
  assert.equal(db.state.eventStates.has(shop), false);
});

test("out-of-order stale product and billing events are cancelled instead of overwriting newer state", async () => {
  const db = createPooledMockDb();
  const shop = "order-shop.myshopify.com";
  const tNew = new Date("2026-12-05T01:00:00Z");
  const tOld = new Date("2026-12-05T00:59:00Z");

  // Newer event completes first
  await enqueueWebhookJob(
    { webhookId: "wh-new", shop, topic: "PRODUCTS_UPDATE", resourceId: "gid://shopify/Product/5", dedupeKey: `${shop}:PRODUCT_SYNC:5`, eventTimestamp: tNew, payload: {} },
    db,
  );
  await drainWebhookQueue({ db, maxJobs: 1, processJob: async () => ({ completed: true }) });

  // Older delayed event arrives later -> cancelled as stale, processor never invoked
  let ranStale = false;
  await enqueueWebhookJob(
    { webhookId: "wh-old", shop, topic: "PRODUCTS_UPDATE", resourceId: "gid://shopify/Product/5", dedupeKey: `${shop}:PRODUCT_SYNC:5`, eventTimestamp: tOld, payload: {} },
    db,
  );
  const summary = await drainWebhookQueue({
    db,
    maxJobs: 1,
    processJob: async () => {
      ranStale = true;
      return { completed: true };
    },
  });
  assert.equal(ranStale, false);
  assert.equal(summary.cancelled, 1);
});

test("global concurrency cap blocks over-claiming, webhookErrorResponse never returns 200 on failures, and Vercel waitUntil is used", async () => {
  const db = createPooledMockDb();
  const shop = "cap-shop.myshopify.com";
  for (let i = 1; i <= 4; i++) {
    await enqueueWebhookJob(
      { webhookId: `wh-cap-${i}`, shop, topic: "PRODUCTS_UPDATE", resourceId: `gid://shopify/Product/${i}`, dedupeKey: `${shop}:PRODUCT_SYNC:${i}`, eventTimestamp: new Date(), payload: {} },
      db,
    );
  }
  const c1 = await claimNextWebhookJob({ workerId: "w1", maxConcurrency: 2 }, db);
  const c2 = await claimNextWebhookJob({ workerId: "w2", maxConcurrency: 2 }, db);
  const c3 = await claimNextWebhookJob({ workerId: "w3", maxConcurrency: 2 }, db);
  assert.ok(c1 && c2);
  assert.equal(c3, null, "third worker must be blocked by global concurrency limit of 2");

  // Never return 200 on P2024 or DB failure; preserve Shopify 401 HMAC responses
  const hmacResp = webhookErrorResponse(new Response("Unauthorized", { status: 401 }), { topic: "PRODUCTS_UPDATE", shop });
  assert.equal(hmacResp.status, 401);
  const poolErr = Object.assign(new Error("Timed out fetching a new connection from the connection pool postgres://user:pass@host/db"), { code: "P2024" });
  const errResp = webhookErrorResponse(poolErr, { topic: "PRODUCTS_UPDATE", shop });
  assert.equal(errResp.status, 503);
  assert.ok(!sanitizeError(poolErr).includes("user:pass"));

  // Vercel waitUntil symbol integration
  const sym = Symbol.for("@vercel/request-context");
  const registered = [];
  global[sym] = { get: () => ({ waitUntil: (p) => registered.push(p) }) };
  try {
    const usedVercel = scheduleBackgroundTask(Promise.resolve("ok"));
    assert.equal(usedVercel, true);
    assert.equal(registered.length, 1);
    await registered[0];
  } finally {
    delete global[sym];
  }
});

test("scheduleQueueDrain enforces single-flight per container under 20 concurrent webhook triggers", async () => {
  const db = createPooledMockDb({ connectionLimit: 3, poolTimeoutMs: 2000, queryLatencyMs: 2 });
  const shop = "single-flight.myshopify.com";
  for (let i = 1; i <= 6; i++) {
    await enqueueWebhookJob(
      {
        webhookId: `wh-sf-${i}`,
        shop,
        topic: "PRODUCTS_UPDATE",
        resourceId: `gid://shopify/Product/${i}`,
        dedupeKey: `${shop}:PRODUCT_SYNC:${i}`,
        eventTimestamp: new Date(Date.now() + i),
        payload: { id: i },
      },
      db,
    );
  }

  let activeProcessors = 0;
  let peakProcessors = 0;
  const processed = [];

  // Fire 20 concurrent scheduleQueueDrain() calls simulating a 20-webhook burst on one Vercel instance
  for (let i = 0; i < 20; i++) {
    scheduleQueueDrain({
      db,
      maxJobs: 10,
      maxConcurrency: 2,
      timeBudgetMs: 10_000,
      processJob: async (job) => {
        activeProcessors += 1;
        if (activeProcessors > peakProcessors) peakProcessors = activeProcessors;
        await new Promise((r) => setTimeout(r, 15));
        processed.push(job.resourceId);
        activeProcessors -= 1;
        return { completed: true };
      },
    });
  }

  await flushBackgroundTasks();
  assert.equal(peakProcessors, 1, "single-flight must run at most 1 drain loop per container");
  assert.equal(processed.length, 6, "all 6 queued jobs must be drained");
  assert.equal(db.stats().poolTimeouts, 0, "zero P2024 pool timeouts during single-flight burst");
});

test("getShopRuleSummary coalesces concurrent cold lookups and ingestProductWebhook handles echo/edit/dedupe", async () => {
  const db = createPooledMockDb({ connectionLimit: 3, poolTimeoutMs: 2000, queryLatencyMs: 10 });
  const shop = "coalesce-shop.myshopify.com";
  invalidateShopRuleCache(shop);

  let optionSetQueries = 0;
  const origFindMany = db.optionSet.findMany;
  db.optionSet.findMany = (...args) => {
    optionSetQueries += 1;
    return origFindMany(...args);
  };

  db.state.optionSets = [
    {
      id: "set-col",
      shop,
      status: "ACTIVE",
      rules: {
        mode: "match",
        match: "all",
        conditions: [
          { field: "tag", op: "is", value: "vip" },
          { field: "collection", op: "is", value: "gid://shopify/Collection/55" },
        ],
      },
    },
  ];

  // 25 concurrent cold requests must coalesce into exactly 1 optionSet.findMany DB query
  const summaries = await Promise.all(Array.from({ length: 25 }, () => getShopRuleSummary(shop, db)));
  assert.equal(optionSetQueries, 1, "25 concurrent rule summary lookups must coalesce into 1 DB query");
  assert.equal(summaries[0].hasRuleSets, true);
  assert.equal(summaries[0].collectionIds.has("gid://shopify/Collection/55"), true);

  // Cache invalidation forces a fresh query
  invalidateShopRuleCache(shop);
  await getShopRuleSummary(shop, db);
  assert.equal(optionSetQueries, 2);

  // ingestProductWebhook enqueues a real product edit and deduplicates repeat webhookId
  const payload = { id: 88, admin_graphql_api_id: "gid://shopify/Product/88", tags: "vip", vendor: "A", product_type: "Shirt", status: "active" };
  const first = await ingestProductWebhook(
    {
      webhookId: "wh-ingest-1",
      shop,
      topic: "PRODUCTS_UPDATE",
      resourceId: "gid://shopify/Product/88",
      dedupeKey: `${shop}:PRODUCT_SYNC:gid://shopify/Product/88`,
      eventTimestamp: new Date(),
      payload,
    },
    db,
  );
  assert.equal(first.enqueued, true);

  const dup = await ingestProductWebhook(
    {
      webhookId: "wh-ingest-1",
      shop,
      topic: "PRODUCTS_UPDATE",
      resourceId: "gid://shopify/Product/88",
      dedupeKey: `${shop}:PRODUCT_SYNC:gid://shopify/Product/88`,
      eventTimestamp: new Date(),
      payload,
    },
    db,
  );
  assert.equal(dup.enqueued, false);
  assert.equal(dup.duplicate, true);
});
