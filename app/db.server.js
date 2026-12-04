/* eslint-env node */
import { PrismaClient } from "@prisma/client";

const SLOW_QUERY_MS = Number(process.env.PRISMA_SLOW_QUERY_MS) || 500;

const metrics = {
  totalQueries: 0,
  slowQueries: 0,
  poolTimeouts: 0,
  errors: 0,
  maxDurationMs: 0,
};

export function getDbMetrics() {
  return { ...metrics };
}

export function resetDbMetrics() {
  metrics.totalQueries = 0;
  metrics.slowQueries = 0;
  metrics.poolTimeouts = 0;
  metrics.errors = 0;
  metrics.maxDurationMs = 0;
}

export function isPoolTimeoutError(error) {
  if (!error) return false;
  if (error.code === "P2024") return true;
  const msg = String(error.message ?? "");
  return msg.includes("P2024") || msg.includes("Timed out fetching a new connection from the connection pool");
}

function createMonitoredPrismaClient() {
  // Prisma Postgres (pooled.db.prisma.io) runs PgBouncer >= 1.21.0 in transaction mode,
  // where Prisma recommends NOT forcing pgbouncer=true. DATABASE_URL is used as-is for
  // runtime traffic; DIRECT_URL in prisma/schema.prisma handles migrations separately.
  const base = new PrismaClient();
  return base.$extends({
    name: "query-monitoring",
    query: {
      $allModels: {
        async $allOperations({ model, operation, args, query }) {
          const start = Date.now();
          metrics.totalQueries += 1;
          try {
            const result = await query(args);
            const durationMs = Date.now() - start;
            if (durationMs > metrics.maxDurationMs) metrics.maxDurationMs = durationMs;
            if (durationMs >= SLOW_QUERY_MS) {
              metrics.slowQueries += 1;
              console.warn(
                JSON.stringify({
                  event: "PRISMA_SLOW_QUERY",
                  model,
                  operation,
                  durationMs,
                  thresholdMs: SLOW_QUERY_MS,
                }),
              );
            }
            return result;
          } catch (error) {
            const durationMs = Date.now() - start;
            metrics.errors += 1;
            if (isPoolTimeoutError(error)) {
              metrics.poolTimeouts += 1;
              console.error(
                JSON.stringify({
                  event: "PRISMA_POOL_TIMEOUT",
                  code: error?.code ?? "P2024",
                  model,
                  operation,
                  durationMs,
                }),
              );
            }
            throw error;
          }
        },
      },
    },
  });
}

// Reuse the Prisma client across warm serverless invocations (and honor test mocks on global.prismaGlobal).
const prisma = global.prismaGlobal ?? createMonitoredPrismaClient();
global.prismaGlobal = prisma;

export default prisma;
