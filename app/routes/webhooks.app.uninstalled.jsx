import { authenticate, evictCachedSessionsForShop } from "../shopify.server";
import { eraseShopData } from "../options.server";
import { extractWebhookMeta, logWebhookMetric, webhookErrorResponse } from "../webhook-queue.server";

// app/uninstalled: atomically erase shop option sets/sessions/billing, cancel active queued jobs,
// and stamp ShopEventState.uninstalledAt so late pre-uninstall webhooks are rejected.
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

    await eraseShopData(shop, { uninstalledAt: meta.eventTimestamp, eraseAll: false });
    evictCachedSessionsForShop(shop);
    logWebhookMetric({ topic, shop, webhookId, outcome: "processed", durationMs: Date.now() - startedAt, status: 200 });
    return new Response();
  } catch (error) {
    return webhookErrorResponse(error, { topic, shop, webhookId, startedAt });
  }
};
