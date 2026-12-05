import { authenticate, evictCachedSessionsForShop } from "../shopify.server";
import { eraseShopData } from "../options.server";
import { extractWebhookMeta, logWebhookMetric, webhookErrorResponse } from "../webhook-queue.server";

// GDPR compliance webhooks. authenticate.webhook rejects bad HMACs with 401, which Shopify's review checks.
// We store no customer data, so data_request/customers/redact need no work.
// shop/redact arrives 48h after uninstall: erase every table row for the shop including queued jobs.
export const action = async ({ request }) => {
  const startedAt = Date.now();
  let shop;
  let topic;
  let webhookId;
  try {
    const ctx = await authenticate.webhook(request);
    shop = ctx.shop;
    topic = ctx.topic;
    const meta = extractWebhookMeta(request, { shop, topic, payload: ctx.payload });
    webhookId = meta.webhookId;

    if (topic === "SHOP_REDACT") {
      await eraseShopData(shop, { eraseAll: true });
      evictCachedSessionsForShop(shop);
    }

    logWebhookMetric({ topic, shop, webhookId, outcome: "processed", durationMs: Date.now() - startedAt, status: 200 });
    return new Response();
  } catch (error) {
    return webhookErrorResponse(error, { topic, shop, webhookId, startedAt });
  }
};
