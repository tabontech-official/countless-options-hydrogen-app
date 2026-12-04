import { authenticate } from "../shopify.server";
import {
  drainWebhookQueue,
  enqueueWebhookJob,
  extractWebhookMeta,
  logWebhookMetric,
  scheduleBackgroundTask,
  shouldSuppressProductWebhook,
  webhookErrorResponse,
} from "../webhook-queue.server";

// products/create and products/update: verifies HMAC, skips manual-only shops and self-triggered
// metafield echoes, then durably enqueues the sync job before returning 200 within Shopify's 5s SLA.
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

    const suppression = await shouldSuppressProductWebhook(shop, payload, meta.eventTimestamp);
    if (suppression.suppress) {
      logWebhookMetric({
        topic,
        shop,
        webhookId,
        outcome: `suppressed_${suppression.reason}`,
        durationMs: Date.now() - startedAt,
        status: 200,
      });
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
      scheduleBackgroundTask(drainWebhookQueue({ maxJobs: 5, timeBudgetMs: 20_000 }));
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
