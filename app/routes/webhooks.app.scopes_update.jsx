import { authenticate, evictCachedSession } from "../shopify.server";
import db from "../db.server";
import { extractWebhookMeta, logWebhookMetric, webhookErrorResponse } from "../webhook-queue.server";

export const action = async ({ request }) => {
  const startedAt = Date.now();
  let shop;
  let topic;
  let webhookId;
  try {
    const ctx = await authenticate.webhook(request);
    shop = ctx.shop;
    topic = ctx.topic;
    const { payload, session } = ctx;
    const meta = extractWebhookMeta(request, { shop, topic, payload });
    webhookId = meta.webhookId;

    const current = payload?.current;
    if (session && current != null) {
      await db.session.update({
        where: { id: session.id },
        data: { scope: current.toString() },
      });
      evictCachedSession(session.id);
    }

    logWebhookMetric({ topic, shop, webhookId, outcome: "processed", durationMs: Date.now() - startedAt, status: 200 });
    return new Response();
  } catch (error) {
    return webhookErrorResponse(error, { topic, shop, webhookId, startedAt });
  }
};
