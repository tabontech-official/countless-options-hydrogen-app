import { authenticate } from "../shopify.server";
import {
  drainWebhookQueue,
  enqueueWebhookJob,
  extractWebhookMeta,
  logWebhookMetric,
  scheduleBackgroundTask,
  webhookErrorResponse,
} from "../webhook-queue.server";

/**
 * Webhook handler for app_subscriptions/update.
 * Verifies HMAC and durably enqueues billing reconciliation so full-catalog Pro/Free syncs
 * never breach Shopify's 5s timeout or starve the connection pool.
 */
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

    const queued = await enqueueWebhookJob({
      webhookId: meta.webhookId,
      shop,
      topic,
      resourceId: meta.resourceId,
      dedupeKey: meta.dedupeKey,
      eventTimestamp: meta.eventTimestamp,
      payload: {
        status: payload?.app_subscription?.status ?? null,
        name: payload?.app_subscription?.name ?? null,
        admin_graphql_api_id: payload?.app_subscription?.admin_graphql_api_id ?? null,
      },
    });

    if (queued.enqueued) {
      scheduleBackgroundTask(drainWebhookQueue({ maxJobs: 3, timeBudgetMs: 20_000 }));
    }

    logWebhookMetric({
      topic,
      shop,
      webhookId,
      outcome: queued.enqueued ? "queued" : queued.duplicate ? "duplicate" : queued.reason ?? "skipped",
      durationMs: Date.now() - startedAt,
      status: 200,
    });
    return new Response(null, { status: 200 });
  } catch (error) {
    return webhookErrorResponse(error, { topic, shop, webhookId, startedAt });
  }
};
