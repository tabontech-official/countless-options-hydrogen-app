/* eslint-env node */
import prisma, { getDbMetrics } from "../db.server";
import { drainWebhookQueue, requeueFailedJobs, WEBHOOK_STATUS } from "../webhook-queue.server";

/**
 * Secured background worker & cron safety-sweep endpoint for durable WebhookJob processing.
 * Guarantees pending jobs and recovered stale-locked jobs cannot remain unprocessed if an
 * immediate waitUntil() dispatch times out or hits global concurrency limits.
 *
 * Optional query params:
 *   ?recoverFailed=1         Requeue FAILED jobs before draining (optional &shop=... or &jobId=...)
 *   ?maxJobs=20              Override max jobs per run (clamped 1..50)
 */
export const loader = async ({ request }) => handleWorker(request);
export const action = async ({ request }) => handleWorker(request);

async function handleWorker(request) {
  const cronSecret = process.env.CRON_SECRET;
  if (cronSecret) {
    const authHeader = request.headers.get("Authorization");
    if (authHeader !== `Bearer ${cronSecret}`) {
      console.warn("[WEBHOOK_WORKER] Unauthorized request rejected");
      return Response.json({ error: "Unauthorized" }, { status: 401 });
    }
  } else if (process.env.NODE_ENV === "production") {
    console.warn("[WEBHOOK_WORKER] CRON_SECRET is not configured in production; rejecting request");
    return Response.json({ error: "Unauthorized: CRON_SECRET not configured" }, { status: 401 });
  }

  const url = new URL(request.url);
  const maxJobs = Math.min(50, Math.max(1, Number(url.searchParams.get("maxJobs")) || 20));
  let requeuedFailed = 0;

  if (url.searchParams.get("recoverFailed") === "1" || url.searchParams.get("recoverFailed") === "true") {
    requeuedFailed = await requeueFailedJobs({
      shop: url.searchParams.get("shop") || undefined,
      jobId: url.searchParams.get("jobId") || undefined,
      limit: maxJobs,
    });
  }

  const result = await drainWebhookQueue({ maxJobs, timeBudgetMs: 25_000, forceRecover: true });
  const pendingRemaining = prisma?.webhookJob
    ? await prisma.webhookJob.count({ where: { status: WEBHOOK_STATUS.PENDING } })
    : 0;

  return Response.json({
    success: true,
    requeuedFailed,
    pendingRemaining,
    ...result,
    dbMetrics: getDbMetrics(),
  });
}
