import { authenticate } from "../shopify.server";
import {
  extractWebhookMeta,
  ingestProductWebhook,
  logWebhookMetric,
  scheduleQueueDrain,
  webhookErrorResponse,
} from "../webhook-queue.server";

// products/create and products/update: verifies HMAC, skips manual-only shops and self-triggered
// metafield echoes, then durably enqueues the sync job in a single SQL CTE before returning 200.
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

    const queued = await ingestProductWebhook({
      webhookId: meta.webhookId,
      shop,
      topic,
      resourceId: meta.resourceId,
      dedupeKey: meta.dedupeKey,
      eventTimestamp: meta.eventTimestamp,
      payload,
    });

    if (queued.enqueued) {
      scheduleQueueDrain({ maxJobs: 5, timeBudgetMs: 20_000 });
    }

    logWebhookMetric({
      topic,
      shop,
      webhookId,
      outcome: queued.enqueued
        ? "queued"
        : queued.duplicate
          ? "duplicate"
          : queued.reason
            ? `suppressed_${queued.reason}`
            : "skipped",
      durationMs: Date.now() - startedAt,
      status: 200,
    });
    return new Response();
  } catch (error) {
    return webhookErrorResponse(error, { topic, shop, webhookId, startedAt });
  }
};
