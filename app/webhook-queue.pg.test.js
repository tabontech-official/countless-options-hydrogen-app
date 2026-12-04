// Real PostgreSQL concurrent webhook & connection-pool stress test.
// Run against an ephemeral Postgres instance:
//   TEST_DATABASE_URL="postgresql://postgres:postgres@127.0.0.1:5439/testdb?connection_limit=3&pool_timeout=10" npx vite-node app/webhook-queue.pg.test.js
/* eslint-env node */
import { test } from "node:test";
import assert from "node:assert/strict";
import { PrismaClient } from "@prisma/client";
import {
  claimNextWebhookJob,
  drainWebhookQueue,
  enqueueWebhookJob,
  invalidateShopWebhookJobs,
  recordProductSyncStates,
  recoverStaleLocks,
  requeueFailedJobs,
  shouldSuppressProductWebhook,
  WEBHOOK_STATUS,
} from "./webhook-queue.server.js";

const url = process.env.TEST_DATABASE_URL;

test("real PostgreSQL concurrent stress test (connection_limit=3, pool_timeout=10)", { skip: !url }, async () => {
  const db = new PrismaClient({ datasources: { db: { url } } });
  const shop = "pg-stress.myshopify.com";
  try {
    // Clean slate
    await db.webhookJob.deleteMany({ where: { shop } });
    await db.productSyncState.deleteMany({ where: { shop } });
    await db.shopEventState.deleteMany({ where: { shop } });
    await db.optionSet.deleteMany({ where: { shop } });

    // Seed an active rule-based option set
    await db.optionSet.create({
      data: {
        shop,
        name: "Engraving Rules",
        status: "ACTIVE",
        fields: [{ id: "f1", type: "text", label: "Engraving", required: false }],
        rules: { mode: "match", match: "all", conditions: [{ field: "tag", op: "is", value: "engrave" }] },
      },
    });

    // 1. Self-sync suppression across real Postgres ProductSyncState UNNEST upsert
    await recordProductSyncStates(
      shop,
      [{ id: "gid://shopify/Product/999", tags: ["engrave"], vendor: "Acme", productType: "Rings", status: "ACTIVE" }],
      db,
    );
    const suppressed = await shouldSuppressProductWebhook(
      shop,
      { id: 999, admin_graphql_api_id: "gid://shopify/Product/999", tags: "engrave", vendor: "Acme", product_type: "Rings", status: "active" },
      new Date(),
      db,
    );
    assert.deepEqual(suppressed, { suppress: true, reason: "self_sync_echo" });

    // 2. Concurrent burst: 60 simultaneous webhook deliveries (including 10 exact duplicates) across 10 products
    const latencies = [];
    const baseTime = Date.now();
    const startBurst = Date.now();
    const results = await Promise.all(
      Array.from({ length: 60 }, (_, i) => {
        const t0 = Date.now();
        const productNum = (i % 10) + 1;
        // Last 10 deliveries duplicate webhookIds 0..9
        const webhookId = i >= 50 ? `pg-wh-${i - 50}` : `pg-wh-${i}`;
        return enqueueWebhookJob(
          {
            webhookId,
            shop,
            topic: "PRODUCTS_UPDATE",
            resourceId: `gid://shopify/Product/${productNum}`,
            dedupeKey: `${shop}:PRODUCT_SYNC:gid://shopify/Product/${productNum}`,
            eventTimestamp: new Date(baseTime + i * 10),
            payload: { id: productNum },
          },
          db,
        ).then((r) => {
          latencies.push(Date.now() - t0);
          return r;
        });
      }),
    );
    const totalBurstMs = Date.now() - startBurst;
    latencies.sort((a, b) => a - b);
    const p50 = latencies[Math.floor(latencies.length * 0.5)];
    const p95 = latencies[Math.floor(latencies.length * 0.95)];
    const max = latencies[latencies.length - 1];

    console.log(JSON.stringify({ event: "PG_STRESS_ENQUEUE", count: 60, totalBurstMs, p50Ms: p50, p95Ms: p95, maxMs: max }));
    assert.equal(results.filter((r) => r.enqueued).length, 50);
    assert.equal(results.filter((r) => r.duplicate).length, 10);
    assert.ok(max < 5000, `max enqueue latency ${max}ms must be well below 5000ms`);

    // 3. Multi-instance concurrency enforcement: 10 concurrent worker loops racing with maxConcurrency=2
    let activeNow = 0;
    let peakActive = 0;
    const processedKeys = [];
    await Promise.all(
      Array.from({ length: 10 }, (_, w) =>
        drainWebhookQueue({
          db,
          workerId: `pg-worker-${w}`,
          maxJobs: 15,
          maxConcurrency: 2,
          processJob: async (job) => {
            activeNow += 1;
            if (activeNow > peakActive) peakActive = activeNow;
            await new Promise((r) => setTimeout(r, 25));
            processedKeys.push(job.dedupeKey);
            activeNow -= 1;
            return { completed: true };
          },
        }),
      ),
    );

    console.log(JSON.stringify({ event: "PG_STRESS_DRAIN", peakActive, executed: processedKeys.length }));
    assert.ok(peakActive <= 2, `global concurrency limit violated: peakActive=${peakActive}`);
    // Wait: because 10 workers race while jobs take 25ms, drain again in case remaining jobs waited behind cap=2
    let remaining = await db.webhookJob.count({ where: { shop, status: WEBHOOK_STATUS.PENDING } });
    while (remaining > 0) {
      await drainWebhookQueue({
        db,
        workerId: "pg-sweep",
        maxJobs: 20,
        maxConcurrency: 2,
        processJob: async (job) => {
          processedKeys.push(job.dedupeKey);
          return { completed: true };
        },
      });
      remaining = await db.webhookJob.count({ where: { shop, status: WEBHOOK_STATUS.PENDING } });
    }
    assert.equal(processedKeys.length, 10, "50 burst updates across 10 products should coalesce into 10 executions");
    assert.equal(await db.webhookJob.count({ where: { shop, status: WEBHOOK_STATUS.COMPLETED } }), 50);

    // 4. Real Postgres stale-lock recovery & failed-job recovery
    const stuck = await enqueueWebhookJob(
      {
        webhookId: "pg-wh-stuck",
        shop,
        topic: "COLLECTIONS_UPDATE",
        resourceId: "gid://shopify/Collection/1",
        dedupeKey: `${shop}:COLLECTIONS_UPDATE:gid://shopify/Collection/1`,
        eventTimestamp: new Date(),
        payload: { id: 1 },
        maxAttempts: 2,
      },
      db,
    );
    const claimed = await claimNextWebhookJob({ workerId: "crashed-worker", maxConcurrency: 2 }, db);
    assert.equal(claimed.id, stuck.job.id);
    await db.webhookJob.update({
      where: { id: claimed.id },
      data: { lockedAt: new Date(Date.now() - 120_000) },
    });
    const rec = await recoverStaleLocks({ staleLockMs: 90_000 }, db);
    assert.equal(rec.requeued, 1);

    // Mark FAILED and verify requeueFailedJobs recovers it
    await db.webhookJob.update({ where: { id: claimed.id }, data: { status: WEBHOOK_STATUS.FAILED } });
    assert.equal(await requeueFailedJobs({ shop }, db), 1);

    // 5. Uninstall invalidation + shop/redact complete cleanup
    await invalidateShopWebhookJobs(shop, { uninstalledAt: new Date(), eraseAll: false }, db);
    const afterUninstall = await db.webhookJob.findUnique({ where: { id: claimed.id } });
    assert.equal(afterUninstall.status, WEBHOOK_STATUS.CANCELLED);

    await invalidateShopWebhookJobs(shop, { eraseAll: true }, db);
    assert.equal(await db.webhookJob.count({ where: { shop } }), 0);
    assert.equal(await db.productSyncState.count({ where: { shop } }), 0);
    assert.equal(await db.shopEventState.count({ where: { shop } }), 0);
  } finally {
    await db.$disconnect();
  }
});
