import { authenticate } from "../shopify.server";
import {
  enqueueWebhookJob,
  extractWebhookMeta,
  getShopRuleSummary,
  logWebhookMetric,
  scheduleQueueDrain,
  webhookErrorResponse,
} from "../webhook-queue.server";

// collections/update: verifies HMAC, checks if any active rule-based set references this collection,
// and durably enqueues the sync job so large collections never breach Shopify's 5s webhook deadline.
export const action = async ({ request }) => {
  const startedAt = Date.now();
  let shop;
  let topic;
  let webhookId;
  try {
    const ctx = await authenticate.webhook(request);
    shop = ctx.shop;
    topic = ctx.topic;
    const { admin, payload } = ctx;
    const meta = extractWebhookMeta(request, { shop, topic, payload });
    webhookId = meta.webhookId;

    if (!admin) {
      logWebhookMetric({ topic, shop, webhookId, outcome: "skipped_uninstalled", durationMs: Date.now() - startedAt, status: 200 });
      return new Response();
    }

    const summary = await getShopRuleSummary(shop);
    const affected = Boolean(meta.resourceId && summary.collectionIds.has(meta.resourceId));
    if (!affected) {
      logWebhookMetric({ topic, shop, webhookId, outcome: "skipped_unaffected", durationMs: Date.now() - startedAt, status: 200 });
      return new Response();
    }

    const queued = await enqueueWebhookJob({
      webhookId: meta.webhookId,
      shop,
      topic,
      resourceId: meta.resourceId,
      dedupeKey: meta.dedupeKey,
      eventTimestamp: meta.eventTimestamp,
      payload: {
        id: payload?.id ?? null,
        admin_graphql_api_id: meta.resourceId,
        updated_at: payload?.updated_at ?? null,
      },
    });

    if (queued.enqueued) {
      scheduleQueueDrain({ maxJobs: 3, timeBudgetMs: 20_000 });
    }

    logWebhookMetric({
      topic,
      shop,
      webhookId,
      outcome: queued.enqueued ? "queued" : queued.duplicate ? "duplicate" : queued.reason ?? "skipped",
      durationMs: Date.now() - startedAt,
      status: 200,
    });
    return new Response();
  } catch (error) {
    return webhookErrorResponse(error, { topic, shop, webhookId, startedAt });
  }
};
