-- Durable webhook queue, self-sync loop suppression, lifecycle watermarks, and query indexes.
-- All changes are additive except dropping the redundant ShopBilling_shop_idx (shop is already the PK).

-- CreateTable
CREATE TABLE "WebhookJob" (
    "id" TEXT NOT NULL,
    "webhookId" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "topic" TEXT NOT NULL,
    "resourceId" TEXT,
    "dedupeKey" TEXT NOT NULL,
    "eventTimestamp" TIMESTAMP(3),
    "payload" JSONB NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "maxAttempts" INTEGER NOT NULL DEFAULT 5,
    "availableAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lockedAt" TIMESTAMP(3),
    "lockedBy" TEXT,
    "completedAt" TIMESTAMP(3),
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WebhookJob_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProductSyncState" (
    "shop" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "syncedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ProductSyncState_pkey" PRIMARY KEY ("shop","productId")
);

-- CreateTable
CREATE TABLE "ShopEventState" (
    "shop" TEXT NOT NULL,
    "uninstalledAt" TIMESTAMP(3),
    "lastBillingEventAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ShopEventState_pkey" PRIMARY KEY ("shop")
);

-- DropIndex (redundant: ShopBilling.shop is already covered by ShopBilling_pkey)
DROP INDEX IF EXISTS "ShopBilling_shop_idx";

-- CreateIndex
CREATE INDEX "Session_shop_idx" ON "Session"("shop");

-- CreateIndex
CREATE INDEX "OptionSet_shop_status_idx" ON "OptionSet"("shop", "status");

-- CreateIndex
CREATE INDEX "ShopBilling_effectivePlan_plan_downgradeDate_idx" ON "ShopBilling"("effectivePlan", "plan", "downgradeDate");

-- CreateIndex
CREATE UNIQUE INDEX "WebhookJob_webhookId_key" ON "WebhookJob"("webhookId");

-- CreateIndex
CREATE INDEX "WebhookJob_status_availableAt_idx" ON "WebhookJob"("status", "availableAt");

-- CreateIndex
CREATE INDEX "WebhookJob_shop_status_idx" ON "WebhookJob"("shop", "status");

-- CreateIndex
CREATE INDEX "WebhookJob_dedupeKey_status_idx" ON "WebhookJob"("dedupeKey", "status");

-- CreateIndex
CREATE INDEX "WebhookJob_status_lockedAt_idx" ON "WebhookJob"("status", "lockedAt");

-- CreateIndex
CREATE INDEX "ProductSyncState_shop_syncedAt_idx" ON "ProductSyncState"("shop", "syncedAt");
