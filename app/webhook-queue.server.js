/* eslint-env node */
import { createHash, randomUUID } from "node:crypto";
import prisma, { isPoolTimeoutError } from "./db.server";
import { rulesOf } from "./options";

export const WEBHOOK_STATUS = {
  PENDING: "PENDING",
  PROCESSING: "PROCESSING",
  COMPLETED: "COMPLETED",
  FAILED: "FAILED",
  CANCELLED: "CANCELLED",
};

export const DEFAULT_MAX_ATTEMPTS = 5;
export const DEFAULT_GLOBAL_CONCURRENCY = Number(process.env.WEBHOOK_WORKER_CONCURRENCY) || 2;
export const STALE_LOCK_MS = Number(process.env.WEBHOOK_STALE_LOCK_MS) || 90_000;
export const SELF_SYNC_PURE_WINDOW_MS = 60_000;
export const SELF_SYNC_EXTERNAL_WINDOW_MS = 15_000;
const STALE_RECOVERY_INTERVAL_MS = 30_000;
const RULE_CACHE_TTL_MS = 15_000;
const RULE_CACHE_MAX_SIZE = 500;

const WEBHOOK_VISIBLE_RULE_FIELDS = new Set(["tag", "vendor", "type", "status"]);
const VERCEL_REQUEST_CONTEXT_SYMBOL = Symbol.for("@vercel/request-context");

const activeBackgroundTasks = new Set();
// Per-shop short-TTL cache + in-flight coalescing so 50 concurrent webhooks on a cold/warm container
// issue at most ONE optionSet.findMany query instead of 50.
const ruleSummaryCache = new Map(); // shop -> { hasRuleSets, pureWebhookRules, collectionIds, at }
const ruleSummaryInflight = new Map(); // shop -> Promise<summary>
// In-process single-flight state so a burst of 50 webhooks on one Vercel container runs AT MOST 1 drain loop,
// leaving pool connections free for incoming webhook ingestion and admin requests.
let inProcessDrainPromise = null;
let drainRequestedAgain = false;
let lastStaleRecoveryAt = 0;

export function invalidateShopRuleCache(shop) {
  if (shop) {
    ruleSummaryCache.delete(shop);
    ruleSummaryInflight.delete(shop);
  } else {
    ruleSummaryCache.clear();
    ruleSummaryInflight.clear();
  }
}

export async function getShopRuleSummary(shop, db = prisma) {
  const cached = ruleSummaryCache.get(shop);
  if (cached && Date.now() - cached.at < RULE_CACHE_TTL_MS) {
    return cached;
  }
  const inflight = ruleSummaryInflight.get(shop);
  if (inflight) return inflight;

  const promise = (async () => {
    const sets = await db.optionSet.findMany({
      where: { shop, status: "ACTIVE" },
      select: { rules: true },
    });
    const ruleSets = sets.map((s) => rulesOf(s.rules)).filter((r) => r.mode !== "manual");
    const collectionIds = new Set();
    for (const r of ruleSets) {
      for (const c of r.conditions) {
        if (c.field === "collection" && c.value) collectionIds.add(c.value);
      }
    }
    const summary = {
      hasRuleSets: ruleSets.length > 0,
      pureWebhookRules:
        ruleSets.length > 0 &&
        ruleSets.every((r) => r.mode === "all" || r.conditions.every((c) => WEBHOOK_VISIBLE_RULE_FIELDS.has(c.field))),
      collectionIds,
      at: Date.now(),
    };
    if (ruleSummaryCache.size >= RULE_CACHE_MAX_SIZE && !ruleSummaryCache.has(shop)) {
      const oldestKey = ruleSummaryCache.keys().next().value;
      if (oldestKey !== undefined) ruleSummaryCache.delete(oldestKey);
    }
    ruleSummaryCache.set(shop, summary);
    return summary;
  })();

  ruleSummaryInflight.set(shop, promise);
  try {
    return await promise;
  } finally {
    if (ruleSummaryInflight.get(shop) === promise) {
      ruleSummaryInflight.delete(shop);
    }
  }
}

/**
 * Schedules background work using Vercel's official waitUntil() request context when available
 * (never an unawaited fire-and-forget HTTP fetch). Falls back to tracked in-process execution
 * for local development and tests.
 */
export function scheduleBackgroundTask(promise) {
  const safePromise = Promise.resolve(promise).catch((error) => {
    console.error(
      JSON.stringify({
        event: "WEBHOOK_BACKGROUND_ERROR",
        error: sanitizeError(error),
      }),
    );
  });

  const vercelCtx = global[VERCEL_REQUEST_CONTEXT_SYMBOL]?.get?.();
  if (typeof vercelCtx?.waitUntil === "function") {
    vercelCtx.waitUntil(safePromise);
    return true;
  }

  activeBackgroundTasks.add(safePromise);
  safePromise.finally(() => activeBackgroundTasks.delete(safePromise));
  return false;
}

/**
 * Single-flight background drain scheduler: guarantees at most ONE drainWebhookQueue() runs
 * per Node/Vercel container at a time, preventing concurrent waitUntil bursts from starving
 * the 3-connection Prisma pool. If more webhooks arrive mid-drain, schedules one follow-up pass.
 */
export function scheduleQueueDrain(options = {}) {
  if (inProcessDrainPromise) {
    drainRequestedAgain = true;
    return false;
  }
  const startedAt = Date.now();
  const totalBudgetMs = options.timeBudgetMs ?? 20_000;
  const run = (async () => {
    try {
      let passes = 0;
      do {
        drainRequestedAgain = false;
        const remainingMs = totalBudgetMs - (Date.now() - startedAt);
        if (passes > 0 && remainingMs <= 1_000) break;
        await drainWebhookQueue({ ...options, timeBudgetMs: Math.max(1_000, remainingMs) });
        passes += 1;
      } while (drainRequestedAgain && passes < 2);
    } finally {
      inProcessDrainPromise = null;
    }
  })();
  inProcessDrainPromise = run;
  return scheduleBackgroundTask(run);
}

export async function flushBackgroundTasks() {
  while (activeBackgroundTasks.size > 0) {
    await Promise.allSettled([...activeBackgroundTasks]);
  }
}

export function sanitizeError(error) {
  const raw = typeof error === "string" ? error : error?.message || String(error || "Unknown error");
  return raw
    .replace(/postgres(?:ql)?:\/\/[^\s"'`]+/gi, "[REDACTED_DB_URL]")
    .replace(/shpat_[a-zA-Z0-9_-]+/g, "[REDACTED_TOKEN]")
    .replace(/Bearer\s+[a-zA-Z0-9._-]+/gi, "Bearer [REDACTED]")
    .slice(0, 500);
}

export function retryDelayMs(attempts) {
  const exp = Math.max(0, (Number(attempts) || 1) - 1);
  return Math.min(300_000, 5_000 * 2 ** exp);
}

/**
 * Parses Shopify webhook metadata (idempotency ID, trigger timestamp, resource ID, dedupeKey).
 */
export function extractWebhookMeta(request, { shop, topic, payload }) {
  const headers = request?.headers;
  const headerWebhookId = headers?.get?.("X-Shopify-Webhook-Id") || headers?.get?.("x-shopify-webhook-id");
  const triggeredAt = headers?.get?.("X-Shopify-Triggered-At") || headers?.get?.("x-shopify-triggered-at");

  const parsedTriggered = triggeredAt ? new Date(triggeredAt) : null;
  const parsedUpdated = payload?.updated_at ? new Date(payload.updated_at) : null;
  const eventTimestamp =
    parsedTriggered && !Number.isNaN(parsedTriggered.getTime())
      ? parsedTriggered
      : parsedUpdated && !Number.isNaN(parsedUpdated.getTime())
        ? parsedUpdated
        : new Date();

  let resourceId = null;
  if (topic === "PRODUCTS_CREATE" || topic === "PRODUCTS_UPDATE" || topic === "PRODUCTS_DELETE") {
    resourceId = payload?.admin_graphql_api_id || (payload?.id ? `gid://shopify/Product/${payload.id}` : null);
  } else if (topic === "COLLECTIONS_UPDATE") {
    resourceId = payload?.admin_graphql_api_id || (payload?.id ? `gid://shopify/Collection/${payload.id}` : null);
  } else if (topic === "APP_SUBSCRIPTIONS_UPDATE") {
    resourceId = payload?.app_subscription?.admin_graphql_api_id || "billing";
  }

  const dedupeTopic = topic === "PRODUCTS_CREATE" || topic === "PRODUCTS_UPDATE" ? "PRODUCT_SYNC" : topic;
  const dedupeKey = `${shop}:${dedupeTopic}:${resourceId ?? "shop"}`;

  const webhookId =
    headerWebhookId ||
    `fallback:${createHash("sha256")
      .update(`${shop}:${topic}:${resourceId ?? ""}:${eventTimestamp.toISOString()}:${JSON.stringify(payload ?? {})}`)
      .digest("hex")
      .slice(0, 32)}`;

  return { webhookId, resourceId, dedupeKey, eventTimestamp };
}

/**
 * Deterministic fingerprint of product attributes visible in both GraphQL Product and
 * Shopify products/update REST webhook payloads.
 */
export function productPayloadFingerprint(productLike) {
  const rawTags = productLike?.tags;
  const tags = (Array.isArray(rawTags) ? rawTags : typeof rawTags === "string" ? rawTags.split(",") : [])
    .map((t) => String(t).trim().toLowerCase())
    .filter(Boolean)
    .sort();
  const vendor = String(productLike?.vendor ?? "")
    .trim()
    .toLowerCase();
  const productType = String(productLike?.productType ?? productLike?.product_type ?? "")
    .trim()
    .toLowerCase();
  const status = String(productLike?.status ?? "")
    .trim()
    .toUpperCase();
  return createHash("sha256").update(JSON.stringify({ tags, vendor, productType, status })).digest("hex");
}

/**
 * Records app-initiated metafield writes per (shop, productId) so self-triggered
 * products/update echoes arriving on any Vercel instance can be recognized and skipped.
 */
export async function recordProductSyncStates(shop, products, db = prisma) {
  if (!products?.length || !db?.productSyncState) return;
  const now = new Date();
  const rows = products
    .filter((p) => p?.id)
    .map((p) => ({
      shop,
      productId: p.id,
      fingerprint: productPayloadFingerprint(p),
      syncedAt: now,
    }));
  if (!rows.length) return;

  if (typeof db.$executeRaw === "function") {
    const shops = rows.map((r) => r.shop);
    const ids = rows.map((r) => r.productId);
    const fps = rows.map((r) => r.fingerprint);
    await db.$executeRaw`
      INSERT INTO "ProductSyncState" ("shop", "productId", "fingerprint", "syncedAt")
      SELECT s, p, f, ${now}
      FROM UNNEST(${shops}::text[], ${ids}::text[], ${fps}::text[]) AS t(s, p, f)
      ON CONFLICT ("shop", "productId")
      DO UPDATE SET "fingerprint" = EXCLUDED."fingerprint", "syncedAt" = EXCLUDED."syncedAt"
    `;
    return;
  }

  for (const row of rows) {
    await db.productSyncState.upsert({
      where: { shop_productId: { shop: row.shop, productId: row.productId } },
      create: row,
      update: { fingerprint: row.fingerprint, syncedAt: row.syncedAt },
    });
  }
}

/**
 * Checks whether an incoming products/update webhook can be skipped without enqueueing.
 */
export async function shouldSuppressProductWebhook(shop, payload, eventTimestamp, db = prisma) {
  const summary = await getShopRuleSummary(shop, db);
  if (!summary.hasRuleSets) return { suppress: true, reason: "no_rule_sets" };

  const productId = payload?.admin_graphql_api_id || (payload?.id ? `gid://shopify/Product/${payload.id}` : null);
  if (!productId || !db?.productSyncState) return { suppress: false };

  let syncState = null;
  try {
    syncState = await db.productSyncState.findUnique({
      where: { shop_productId: { shop, productId } },
    });
  } catch (error) {
    if (error?.code === "P2021") return { suppress: false };
    throw error;
  }
  if (!syncState) return { suppress: false };

  const incomingFp = productPayloadFingerprint(payload);
  if (syncState.fingerprint !== incomingFp) return { suppress: false };

  const ageMs = Date.now() - new Date(syncState.syncedAt).getTime();
  if (summary.pureWebhookRules && ageMs >= 0 && ageMs <= SELF_SYNC_PURE_WINDOW_MS) {
    return { suppress: true, reason: "self_sync_echo" };
  }

  const eventMs = eventTimestamp ? new Date(eventTimestamp).getTime() : Date.now();
  const syncedMs = new Date(syncState.syncedAt).getTime();
  if (!summary.pureWebhookRules && ageMs >= 0 && ageMs <= SELF_SYNC_EXTERNAL_WINDOW_MS && eventMs <= syncedMs + 5_000) {
    return { suppress: true, reason: "self_sync_echo" };
  }

  return { suppress: false };
}

/**
 * Single-query atomic ingestion for PRODUCTS_CREATE / PRODUCTS_UPDATE on PostgreSQL:
 * Combines ShopEventState stale check, ProductSyncState self-echo suppression, and
 * WebhookJob ON CONFLICT DO NOTHING insert into ONE SQL round-trip (cutting DB load by 4x).
 */
export async function ingestProductWebhook(
  { webhookId, shop, topic, resourceId, dedupeKey, eventTimestamp, payload, maxAttempts = DEFAULT_MAX_ATTEMPTS },
  db = prisma,
) {
  const summary = await getShopRuleSummary(shop, db);
  if (!summary.hasRuleSets) return { enqueued: false, reason: "no_rule_sets" };

  const incomingFp = productPayloadFingerprint(payload);
  const now = new Date();
  const ts = eventTimestamp ? new Date(eventTimestamp) : now;
  const slimPayload = {
    id: payload?.id ?? null,
    admin_graphql_api_id: resourceId,
    updated_at: payload?.updated_at ?? null,
  };

  if (typeof db.$queryRaw === "function") {
    const id = `wh_${randomUUID().replaceAll("-", "")}`;
    const pureCutoff = new Date(now.getTime() - SELF_SYNC_PURE_WINDOW_MS);
    const extCutoff = new Date(now.getTime() - SELF_SYNC_EXTERNAL_WINDOW_MS);
    const syncCutoff = summary.pureWebhookRules ? pureCutoff : extCutoff;
    const checkEventWindow = !summary.pureWebhookRules;
    const eventWindowMax = new Date(ts.getTime() - 5_000);
    const payloadJson = JSON.stringify(slimPayload);

    const [row] = await db.$queryRaw`
      WITH shop_state AS (
        SELECT "uninstalledAt" FROM "ShopEventState" WHERE "shop" = ${shop} LIMIT 1
      ),
      sync_state AS (
        SELECT "fingerprint", "syncedAt" FROM "ProductSyncState"
        WHERE "shop" = ${shop} AND "productId" = ${resourceId ?? ""} LIMIT 1
      ),
      flags AS (
        SELECT
          EXISTS (
            SELECT 1 FROM shop_state WHERE "uninstalledAt" IS NOT NULL AND ${ts} < "uninstalledAt"
          ) AS is_stale,
          EXISTS (
            SELECT 1 FROM sync_state
            WHERE "fingerprint" = ${incomingFp}
              AND "syncedAt" >= ${syncCutoff}
              AND (NOT ${checkEventWindow} OR "syncedAt" >= ${eventWindowMax})
          ) AS is_echo
      ),
      inserted AS (
        INSERT INTO "WebhookJob" (
          "id", "webhookId", "shop", "topic", "resourceId", "dedupeKey",
          "eventTimestamp", "payload", "status", "attempts", "maxAttempts",
          "availableAt", "createdAt", "updatedAt"
        )
        SELECT
          ${id}, ${webhookId}, ${shop}, ${topic}, ${resourceId}::text, ${dedupeKey},
          ${ts}, ${payloadJson}::jsonb, 'PENDING', 0, ${maxAttempts},
          ${now}, ${now}, ${now}
        FROM flags
        WHERE NOT flags.is_stale AND NOT flags.is_echo
        ON CONFLICT ("webhookId") DO NOTHING
        RETURNING "id"
      )
      SELECT
        (SELECT "id" FROM inserted) AS "insertedId",
        (SELECT is_stale FROM flags) AS "isStale",
        (SELECT is_echo FROM flags) AS "isEcho"
    `;

    if (row?.isStale) return { enqueued: false, stale: true, reason: "stale_pre_uninstall" };
    if (row?.isEcho) return { enqueued: false, reason: "self_sync_echo" };
    if (row?.insertedId) return { enqueued: true, duplicate: false, jobId: row.insertedId };
    return { enqueued: false, duplicate: true };
  }

  // Fallback for in-memory mock DBs in unit tests
  const suppression = await shouldSuppressProductWebhook(shop, payload, ts, db);
  if (suppression.suppress) return { enqueued: false, reason: suppression.reason };
  return enqueueWebhookJob(
    { webhookId, shop, topic, resourceId, dedupeKey, eventTimestamp: ts, payload: slimPayload, maxAttempts },
    db,
  );
}

/**
 * Durably enqueues a webhook job with X-Shopify-Webhook-Id deduplication and stale pre-uninstall check
 * in a SINGLE SQL query on PostgreSQL. Throws on DB errors (including P2024) so caller returns 503.
 */
export async function enqueueWebhookJob(
  { webhookId, shop, topic, resourceId = null, dedupeKey, eventTimestamp = new Date(), payload = {}, maxAttempts = DEFAULT_MAX_ATTEMPTS },
  db = prisma,
) {
  const now = new Date();
  const ts = eventTimestamp ? new Date(eventTimestamp) : now;

  if (typeof db.$queryRaw === "function") {
    const id = `wh_${randomUUID().replaceAll("-", "")}`;
    const payloadJson = JSON.stringify(payload ?? {});
    const [row] = await db.$queryRaw`
      WITH shop_state AS (
        SELECT "uninstalledAt" FROM "ShopEventState" WHERE "shop" = ${shop} LIMIT 1
      ),
      flags AS (
        SELECT EXISTS (
          SELECT 1 FROM shop_state WHERE "uninstalledAt" IS NOT NULL AND ${ts} < "uninstalledAt"
        ) AS is_stale
      ),
      inserted AS (
        INSERT INTO "WebhookJob" (
          "id", "webhookId", "shop", "topic", "resourceId", "dedupeKey",
          "eventTimestamp", "payload", "status", "attempts", "maxAttempts",
          "availableAt", "createdAt", "updatedAt"
        )
        SELECT
          ${id}, ${webhookId}, ${shop}, ${topic}, ${resourceId}::text, ${dedupeKey},
          ${ts}, ${payloadJson}::jsonb, 'PENDING', 0, ${maxAttempts},
          ${now}, ${now}, ${now}
        FROM flags
        WHERE NOT flags.is_stale
        ON CONFLICT ("webhookId") DO NOTHING
        RETURNING *
      )
      SELECT
        (SELECT is_stale FROM flags) AS "isStale",
        (SELECT "id" FROM inserted) AS "insertedId"
    `;
    if (row?.isStale) return { enqueued: false, stale: true, reason: "stale_pre_uninstall" };
    if (row?.insertedId) return { enqueued: true, duplicate: false, job: { id: row.insertedId, webhookId, shop, topic } };
    return { enqueued: false, duplicate: true };
  }

  // Fallback for in-memory mock DBs in unit tests
  if (db?.shopEventState) {
    try {
      const state = await db.shopEventState.findUnique({ where: { shop } });
      if (state?.uninstalledAt && ts < new Date(state.uninstalledAt)) {
        return { enqueued: false, stale: true, reason: "stale_pre_uninstall" };
      }
    } catch (error) {
      if (error?.code !== "P2021") throw error;
    }
  }

  try {
    const job = await db.webhookJob.create({
      data: {
        webhookId,
        shop,
        topic,
        resourceId,
        dedupeKey,
        eventTimestamp: ts,
        payload,
        status: WEBHOOK_STATUS.PENDING,
        maxAttempts,
        availableAt: now,
      },
    });
    return { enqueued: true, duplicate: false, job };
  } catch (error) {
    if (error?.code === "P2002") {
      return { enqueued: false, duplicate: true };
    }
    throw error;
  }
}

/**
 * Records shop uninstall watermark and cancels/deletes queued jobs and sync state for the shop.
 */
export async function invalidateShopWebhookJobs(shop, { uninstalledAt = new Date(), eraseAll = false } = {}, db = prisma) {
  invalidateShopRuleCache(shop);
  const ops = [];
  if (db?.productSyncState) {
    ops.push(db.productSyncState.deleteMany({ where: { shop } }));
  }
  if (eraseAll) {
    if (db?.webhookJob) ops.push(db.webhookJob.deleteMany({ where: { shop } }));
    if (db?.shopEventState) ops.push(db.shopEventState.deleteMany({ where: { shop } }));
  } else {
    if (db?.webhookJob) {
      ops.push(
        db.webhookJob.updateMany({
          where: { shop, status: { in: [WEBHOOK_STATUS.PENDING, WEBHOOK_STATUS.PROCESSING] } },
          data: {
            status: WEBHOOK_STATUS.CANCELLED,
            lockedAt: null,
            lockedBy: null,
            completedAt: uninstalledAt,
            lastError: "Cancelled on shop uninstall",
          },
        }),
      );
    }
    if (db?.shopEventState) {
      ops.push(
        db.shopEventState.upsert({
          where: { shop },
          create: { shop, uninstalledAt },
          update: { uninstalledAt },
        }),
      );
    }
  }
  if (!ops.length) return;
  if (typeof db.$transaction === "function") {
    await db.$transaction(ops);
  } else {
    await Promise.all(ops);
  }
}

/**
 * Recovers jobs whose worker crashed or timed out (lockedAt older than staleLockMs) in a
 * single SQL statement (zero interactive transaction).
 */
export async function recoverStaleLocks({ now = new Date(), staleLockMs = STALE_LOCK_MS } = {}, db = prisma) {
  if (!db?.webhookJob) return { requeued: 0, failed: 0 };
  const cutoff = new Date(now.getTime() - staleLockMs);

  if (typeof db.$queryRaw === "function") {
    const rows = await db.$queryRaw`
      UPDATE "WebhookJob"
      SET "status" = CASE WHEN "attempts" < "maxAttempts" THEN 'PENDING' ELSE 'FAILED' END,
          "lockedAt" = NULL,
          "lockedBy" = NULL,
          "availableAt" = CASE WHEN "attempts" < "maxAttempts" THEN ${now} ELSE "availableAt" END,
          "lastError" = CASE
            WHEN "attempts" < "maxAttempts" THEN 'Recovered from stale worker lock'
            ELSE 'Exceeded max attempts after stale worker lock'
          END,
          "updatedAt" = ${now}
      WHERE "status" = 'PROCESSING'
        AND "lockedAt" IS NOT NULL
        AND "lockedAt" < ${cutoff}
      RETURNING "status"
    `;
    let requeued = 0;
    let failed = 0;
    for (const r of rows) {
      if (r.status === WEBHOOK_STATUS.PENDING) requeued += 1;
      else if (r.status === WEBHOOK_STATUS.FAILED) failed += 1;
    }
    return { requeued, failed };
  }

  // Fallback for in-memory mock DBs in unit tests
  const stale = await db.webhookJob.findMany({
    where: { status: WEBHOOK_STATUS.PROCESSING, lockedAt: { lt: cutoff } },
  });
  let requeued = 0;
  let failed = 0;
  for (const job of stale) {
    if (job.attempts < job.maxAttempts) {
      await db.webhookJob.update({
        where: { id: job.id },
        data: {
          status: WEBHOOK_STATUS.PENDING,
          lockedAt: null,
          lockedBy: null,
          availableAt: now,
          lastError: "Recovered from stale worker lock",
        },
      });
      requeued += 1;
    } else {
      await db.webhookJob.update({
        where: { id: job.id },
        data: {
          status: WEBHOOK_STATUS.FAILED,
          lockedAt: null,
          lockedBy: null,
          lastError: "Exceeded max attempts after stale worker lock",
        },
      });
      failed += 1;
    }
  }
  return { requeued, failed };
}

/**
 * Atomically claims at most one ready PENDING job in ONE single PostgreSQL statement
 * (NO interactive $transaction, NO blocking advisory lock, zero risk of "Unable to start a transaction"
 * or pinning the 3-connection pool). Enforces global concurrency via in-flight count + FOR UPDATE SKIP LOCKED,
 * and coalesces any other pending jobs for the same dedupeKey.
 */
export async function claimNextWebhookJob(
  { workerId = `w-${randomUUID().slice(0, 8)}`, maxConcurrency = DEFAULT_GLOBAL_CONCURRENCY, staleLockMs = STALE_LOCK_MS, now = new Date() } = {},
  db = prisma,
) {
  if (!db?.webhookJob) return null;
  const activeCutoff = new Date(now.getTime() - staleLockMs);

  if (typeof db.$queryRaw === "function") {
    const [claimed] = await db.$queryRaw`
      WITH in_flight AS (
        SELECT COUNT(*)::int AS cnt
        FROM "WebhookJob"
        WHERE "status" = 'PROCESSING'
          AND "lockedAt" IS NOT NULL
          AND "lockedAt" >= ${activeCutoff}
      ),
      next_key AS (
        SELECT j0."dedupeKey"
        FROM "WebhookJob" j0
        WHERE j0."status" = 'PENDING'
          AND j0."availableAt" <= ${now}
          AND (SELECT cnt FROM in_flight) < ${maxConcurrency}
          AND NOT EXISTS (
            SELECT 1 FROM "WebhookJob" p
            WHERE p."dedupeKey" = j0."dedupeKey"
              AND p."status" = 'PROCESSING'
              AND p."lockedAt" >= ${activeCutoff}
          )
        ORDER BY j0."availableAt" ASC, j0."createdAt" ASC
        LIMIT 1
      ),
      winner AS (
        SELECT j."id"
        FROM "WebhookJob" j
        INNER JOIN next_key nk ON j."dedupeKey" = nk."dedupeKey"
        WHERE j."status" = 'PENDING'
          AND j."availableAt" <= ${now}
        ORDER BY j."eventTimestamp" DESC NULLS LAST, j."createdAt" DESC
        LIMIT 1
        FOR UPDATE SKIP LOCKED
      )
      UPDATE "WebhookJob" j
      SET "status" = 'PROCESSING',
          "lockedAt" = ${now},
          "lockedBy" = ${workerId},
          "attempts" = j."attempts" + 1,
          "updatedAt" = ${now}
      FROM winner
      WHERE j."id" = winner."id"
      RETURNING j.*
    `;

    if (!claimed) return null;

    // Coalesce any older pending duplicates for the same dedupeKey in one fast non-blocking update.
    if (typeof db.$executeRaw === "function") {
      await db.$executeRaw`
        UPDATE "WebhookJob"
        SET "status" = 'COMPLETED',
            "completedAt" = ${now},
            "lastError" = ${`Coalesced into ${claimed.id}`},
            "updatedAt" = ${now}
        WHERE "dedupeKey" = ${claimed.dedupeKey}
          AND "status" = 'PENDING'
          AND "id" <> ${claimed.id}
      `;
    }
    return claimed;
  }

  // Fallback for in-memory mock DBs in unit tests
  const inFlight = await db.webhookJob.count({
    where: { status: WEBHOOK_STATUS.PROCESSING, lockedAt: { gte: activeCutoff } },
  });
  if (inFlight >= maxConcurrency) return null;

  const ready = await db.webhookJob.findMany({
    where: { status: WEBHOOK_STATUS.PENDING, availableAt: { lte: now } },
    orderBy: [{ availableAt: "asc" }, { createdAt: "asc" }],
  });
  if (!ready.length) return null;

  const targetKey = ready[0].dedupeKey;
  const sameKey = ready
    .filter((j) => j.dedupeKey === targetKey)
    .sort((a, b) => {
      const ta = a.eventTimestamp ? new Date(a.eventTimestamp).getTime() : 0;
      const tb = b.eventTimestamp ? new Date(b.eventTimestamp).getTime() : 0;
      if (tb !== ta) return tb - ta;
      return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
    });

  const [winner, ...superseded] = sameKey;
  for (const old of superseded) {
    await db.webhookJob.update({
      where: { id: old.id },
      data: {
        status: WEBHOOK_STATUS.COMPLETED,
        completedAt: now,
        lastError: `Coalesced into ${winner.id}`,
      },
    });
  }
  return db.webhookJob.update({
    where: { id: winner.id },
    data: {
      status: WEBHOOK_STATUS.PROCESSING,
      lockedAt: now,
      lockedBy: workerId,
      attempts: winner.attempts + 1,
    },
  });
}

/**
 * Requeues FAILED jobs for recovery after an outage.
 */
export async function requeueFailedJobs({ shop, jobId, limit = 50 } = {}, db = prisma) {
  if (!db?.webhookJob) return 0;
  const where = {
    status: WEBHOOK_STATUS.FAILED,
    ...(shop ? { shop } : {}),
    ...(jobId ? { id: jobId } : {}),
  };
  const failed = await db.webhookJob.findMany({ where, take: limit, select: { id: true } });
  if (!failed.length) return 0;
  const res = await db.webhookJob.updateMany({
    where: { id: { in: failed.map((j) => j.id) } },
    data: {
      status: WEBHOOK_STATUS.PENDING,
      attempts: 0,
      availableAt: new Date(),
      lockedAt: null,
      lockedBy: null,
      lastError: null,
    },
  });
  return res.count ?? failed.length;
}

async function checkJobFreshness(job, db) {
  if (db?.shopEventState) {
    try {
      const state = await db.shopEventState.findUnique({ where: { shop: job.shop } });
      if (state?.uninstalledAt && job.eventTimestamp && new Date(job.eventTimestamp) < new Date(state.uninstalledAt)) {
        return { stale: true, reason: "Stale pre-uninstall event" };
      }
      if (
        job.topic === "APP_SUBSCRIPTIONS_UPDATE" &&
        state?.lastBillingEventAt &&
        job.eventTimestamp &&
        new Date(job.eventTimestamp) < new Date(state.lastBillingEventAt)
      ) {
        return { stale: true, reason: "Stale billing event" };
      }
    } catch (error) {
      if (error?.code !== "P2021") throw error;
    }
  }

  if (job.eventTimestamp && db?.webhookJob) {
    const newerCompleted = await db.webhookJob.findFirst({
      where: {
        dedupeKey: job.dedupeKey,
        status: WEBHOOK_STATUS.COMPLETED,
        eventTimestamp: { gt: new Date(job.eventTimestamp) },
      },
      select: { id: true },
    });
    if (newerCompleted) {
      return { stale: true, reason: `Superseded by newer completed job ${newerCompleted.id}` };
    }
  }
  return { stale: false };
}

export async function executeWebhookJob(job, { db = prisma, getAdmin } = {}) {
  const { shop, topic, payload } = job;
  const resolveAdmin =
    getAdmin ??
    (async (s) => {
      const { unauthenticated } = await import("./shopify.server");
      const ctx = await unauthenticated.admin(s);
      return ctx?.admin ?? null;
    });

  let admin;
  try {
    admin = await resolveAdmin(shop);
  } catch (error) {
    if (/session|not found|uninstalled/i.test(String(error?.message ?? "")) && !isPoolTimeoutError(error)) {
      return { cancelled: true, reason: "Offline session unavailable" };
    }
    throw error;
  }
  if (!admin) return { cancelled: true, reason: "Offline session unavailable" };

  if (topic === "PRODUCTS_CREATE" || topic === "PRODUCTS_UPDATE") {
    const { syncProducts } = await import("./options.server");
    const productGid = job.resourceId || payload?.admin_graphql_api_id || (payload?.id ? `gid://shopify/Product/${payload.id}` : null);
    if (!productGid) return { completed: true };
    const summary = await getShopRuleSummary(shop, db);
    if (summary.hasRuleSets) {
      await syncProducts(admin, shop, [productGid]);
    }
    return { completed: true };
  }

  if (topic === "COLLECTIONS_UPDATE") {
    const { ruleMatches, syncProducts } = await import("./options.server");
    const collectionGid = job.resourceId || payload?.admin_graphql_api_id || (payload?.id ? `gid://shopify/Collection/${payload.id}` : null);
    if (!collectionGid) return { completed: true };
    const sets = await db.optionSet.findMany({
      where: { shop, status: "ACTIVE" },
      select: { rules: true, products: { select: { productId: true } } },
    });
    const affected = sets.filter((s) =>
      rulesOf(s.rules).conditions.some((c) => c.field === "collection" && c.value === collectionGid),
    );
    if (affected.length) {
      const { ids: inCollection } = await ruleMatches(admin, {
        mode: "match",
        match: "all",
        conditions: [{ field: "collection", op: "is", value: collectionGid }],
      });
      await syncProducts(admin, shop, [...affected.flatMap((s) => s.products.map((p) => p.productId)), ...inCollection]);
    }
    return { completed: true };
  }

  if (topic === "APP_SUBSCRIPTIONS_UPDATE") {
    const { forgetPlan, getPlan } = await import("./billing.server");
    const { applyAllSets, enforceFreeDowngrade } = await import("./options.server");
    const { PLAN_FREE, PLAN_PRO } = await import("./options");

    forgetPlan(shop);
    const plan = await getPlan(admin, shop, { maxAge: 0 });
    if (plan.effectivePlan === PLAN_PRO) {
      await applyAllSets(admin, shop);
    } else if (plan.effectivePlan === PLAN_FREE) {
      await enforceFreeDowngrade(admin, shop);
    }
    if (db?.shopEventState && job.eventTimestamp) {
      await db.shopEventState.upsert({
        where: { shop },
        create: { shop, lastBillingEventAt: new Date(job.eventTimestamp) },
        update: { lastBillingEventAt: new Date(job.eventTimestamp) },
      });
    }
    return { completed: true };
  }

  return { completed: true };
}

/**
 * Drains ready jobs from the durable queue within a bounded job count and time budget.
 * Stale-lock recovery is throttled to at most once every 30s (unless forceRecover is true).
 */
export async function drainWebhookQueue({
  db = prisma,
  workerId = `w-${randomUUID().slice(0, 8)}`,
  maxJobs = 5,
  timeBudgetMs = 20_000,
  maxConcurrency = DEFAULT_GLOBAL_CONCURRENCY,
  staleLockMs = STALE_LOCK_MS,
  forceRecover = false,
  processJob = (job) => executeWebhookJob(job, { db }),
} = {}) {
  const startedAt = Date.now();
  let recovered = { requeued: 0, failed: 0 };
  if (forceRecover || startedAt - lastStaleRecoveryAt >= STALE_RECOVERY_INTERVAL_MS) {
    lastStaleRecoveryAt = startedAt;
    recovered = await recoverStaleLocks({ staleLockMs }, db);
  }
  const summary = {
    workerId,
    recovered,
    processed: 0,
    completed: 0,
    cancelled: 0,
    retried: 0,
    failed: 0,
    durationMs: 0,
  };

  for (let i = 0; i < maxJobs; i++) {
    if (Date.now() - startedAt >= timeBudgetMs) break;

    const job = await claimNextWebhookJob({ workerId, maxConcurrency, staleLockMs }, db);
    if (!job) break;

    summary.processed += 1;
    const jobStart = Date.now();

    try {
      const freshness = await checkJobFreshness(job, db);
      if (freshness.stale) {
        await db.webhookJob.update({
          where: { id: job.id },
          data: {
            status: WEBHOOK_STATUS.CANCELLED,
            lockedAt: null,
            lockedBy: null,
            completedAt: new Date(),
            lastError: freshness.reason,
          },
        });
        summary.cancelled += 1;
        logWebhookMetric({ topic: job.topic, shop: job.shop, webhookId: job.webhookId, outcome: "cancelled_stale", durationMs: Date.now() - jobStart });
        continue;
      }

      const result = await processJob(job);
      if (result?.cancelled) {
        await db.webhookJob.update({
          where: { id: job.id },
          data: {
            status: WEBHOOK_STATUS.CANCELLED,
            lockedAt: null,
            lockedBy: null,
            completedAt: new Date(),
            lastError: result.reason ?? "Cancelled",
          },
        });
        summary.cancelled += 1;
        logWebhookMetric({ topic: job.topic, shop: job.shop, webhookId: job.webhookId, outcome: "cancelled", durationMs: Date.now() - jobStart });
      } else {
        await db.webhookJob.update({
          where: { id: job.id },
          data: {
            status: WEBHOOK_STATUS.COMPLETED,
            lockedAt: null,
            lockedBy: null,
            completedAt: new Date(),
            lastError: null,
          },
        });
        summary.completed += 1;
        logWebhookMetric({ topic: job.topic, shop: job.shop, webhookId: job.webhookId, outcome: "completed", durationMs: Date.now() - jobStart });
      }
    } catch (error) {
      const cleanErr = sanitizeError(error);
      const isFinal = job.attempts >= job.maxAttempts;
      const delay = retryDelayMs(job.attempts);
      await db.webhookJob.update({
        where: { id: job.id },
        data: {
          status: isFinal ? WEBHOOK_STATUS.FAILED : WEBHOOK_STATUS.PENDING,
          lockedAt: null,
          lockedBy: null,
          availableAt: isFinal ? job.availableAt : new Date(Date.now() + delay),
          lastError: cleanErr,
        },
      });
      if (isFinal) {
        summary.failed += 1;
        console.error(
          JSON.stringify({
            event: "WEBHOOK_DEAD_LETTER",
            jobId: job.id,
            webhookId: job.webhookId,
            topic: job.topic,
            shop: job.shop,
            attempts: job.attempts,
            error: cleanErr,
            errorCode: error?.code ?? null,
          }),
        );
      } else {
        summary.retried += 1;
      }
      logWebhookMetric({
        topic: job.topic,
        shop: job.shop,
        webhookId: job.webhookId,
        outcome: isFinal ? "failed" : "retried",
        durationMs: Date.now() - jobStart,
        errorCode: error?.code ?? null,
      });
    }
  }

  summary.durationMs = Date.now() - startedAt;
  return summary;
}

export function logWebhookMetric(fields) {
  console.log(JSON.stringify({ event: "WEBHOOK_METRIC", ...fields }));
}

/**
 * Maps webhook handler errors to safe HTTP responses:
 * - Preserves Shopify Response throws (e.g. 401 HMAC failure) untouched.
 * - Returns HTTP 503 for transient DB / P2024 / internal failures (NEVER HTTP 200).
 */
export function webhookErrorResponse(error, { topic, shop, webhookId, startedAt } = {}) {
  if (error instanceof Response) {
    logWebhookMetric({
      topic: topic ?? "UNKNOWN",
      shop: shop ?? "unknown",
      webhookId: webhookId ?? null,
      outcome: "rejected",
      status: error.status,
      durationMs: startedAt ? Date.now() - startedAt : 0,
    });
    return error;
  }
  const poolTimeout = isPoolTimeoutError(error);
  console.error(
    JSON.stringify({
      event: "WEBHOOK_ERROR",
      topic: topic ?? "UNKNOWN",
      shop: shop ?? "unknown",
      webhookId: webhookId ?? null,
      poolTimeout,
      errorCode: error?.code ?? null,
      error: sanitizeError(error),
      durationMs: startedAt ? Date.now() - startedAt : 0,
    }),
  );
  return new Response("Service Unavailable", {
    status: 503,
    headers: { "Retry-After": "5" },
  });
}
