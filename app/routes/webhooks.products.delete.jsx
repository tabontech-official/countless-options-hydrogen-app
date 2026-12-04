import { authenticate } from "../shopify.server";
import db, { isPoolTimeoutError } from "../db.server";
import {
  extractWebhookMeta,
  logWebhookMetric,
  WEBHOOK_STATUS,
  webhookErrorResponse,
} from "../webhook-queue.server";

// Drop deleted products from option sets, cancel any pending sync jobs for that product,
// and keep chosenProductIds clean. Lightweight DB-only work (<50ms).
export const action = async ({ request }) => {
  const startedAt = Date.now();
  let shop;
  let topic;
  let webhookId;
  try {
    const ctx = await authenticate.webhook(request);
    shop = ctx.shop;
    topic = ctx.topic;
    const { payload } = ctx;
    const meta = extractWebhookMeta(request, { shop, topic, payload });
    webhookId = meta.webhookId;
    const gid = meta.resourceId || `gid://shopify/Product/${payload.id}`;

    await db.optionSetProduct.deleteMany({
      where: { productId: gid, optionSet: { shop } },
    });

    if (db.productSyncState) {
      await db.productSyncState.deleteMany({ where: { shop, productId: gid } });
    }

    // Cancel any queued PRODUCT_SYNC jobs for this deleted product so stale updates do not run.
    if (db.webhookJob) {
      await db.webhookJob.updateMany({
        where: {
          dedupeKey: `${shop}:PRODUCT_SYNC:${gid}`,
          status: WEBHOOK_STATUS.PENDING,
        },
        data: {
          status: WEBHOOK_STATUS.CANCELLED,
          completedAt: new Date(),
          lastError: "Cancelled on product delete",
        },
      });
    }

    if (db.shopBilling) {
      try {
        const billing = await db.shopBilling.findUnique({ where: { shop } });
        if (billing?.chosenProductIds && Array.isArray(billing.chosenProductIds) && billing.chosenProductIds.includes(gid)) {
          await db.shopBilling.update({
            where: { shop },
            data: { chosenProductIds: billing.chosenProductIds.filter((id) => id !== gid) },
          });
        }
      } catch (e) {
        if (isPoolTimeoutError(e)) throw e;
        console.warn("Couldn't update shopBilling on product delete:", e.message);
      }
    }

    logWebhookMetric({ topic, shop, webhookId, outcome: "processed", durationMs: Date.now() - startedAt, status: 200 });
    return new Response();
  } catch (error) {
    return webhookErrorResponse(error, { topic, shop, webhookId, startedAt });
  }
};
