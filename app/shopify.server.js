import "@shopify/shopify-app-react-router/adapters/node";
import {
  ApiVersion,
  AppDistribution,
  BillingInterval,
  shopifyApp,
} from "@shopify/shopify-app-react-router/server";
import { PrismaSessionStorage } from "@shopify/shopify-app-session-storage-prisma";
import prisma from "./db.server";
import { PLAN_PRO, PRO_PRICE } from "./options";

const appUrl =
  process.env.SHOPIFY_APP_URL ||
  (process.env.VERCEL_PROJECT_PRODUCTION_URL
    ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`
    : process.env.VERCEL_URL
      ? `https://${process.env.VERCEL_URL}`
      : "");

// Export appUrl for use in routes (billing return URLs, etc)
export { appUrl };

const SESSION_CACHE_TTL_MS = 30_000;
const SESSION_CACHE_MAX_SIZE = 500;
const SESSION_EXPIRY_SAFETY_MS = 60_000;

// Shopify's default PrismaSessionStorage runs a blocking pollForTable() in its constructor with
// a 5-second sleep interval. On serverless (Vercel), cold starts and serverless suspend cause
// this initial check to fail or time out, permanently throwing MissingSessionStorageError for
// all subsequent requests. In production, the Session table already exists; we bypass the
// synthetic polling gate and let Prisma execute queries directly with its native connection pool.
//
// In addition, during webhook bursts (e.g. bulk product updates), Shopify calls loadSession()
// for the same offline_<shop> session dozens of times in parallel on the same warm Vercel container.
// A bounded 30s TTL cache + in-flight request coalescing reduces 50 concurrent Session.findUnique
// queries to 1, while strictly bypassing cache near token expiry and evicting immediately on writes/deletes.
class SessionStorage extends PrismaSessionStorage {
  constructor(prismaClient, options = {}) {
    super(prismaClient, {
      connectionRetries: 1,
      connectionRetryIntervalMs: 50,
      ...options,
    });
    // Attach catch handler to prevent any unhandled rejection crashes in Node.js
    this.ready.catch(() => {});
    this.ready = Promise.resolve(true);
    this.sessionCache = new Map(); // id -> { row, at }
    this.inflightLoads = new Map(); // id -> Promise<row | null>
  }

  // Override to bypass background database polling on serverless
  async pollForTable() {
    return;
  }

  async isReady() {
    return true;
  }

  async ensureReady() {
    return true;
  }

  isCacheableRow(row) {
    if (!row) return false;
    if (row.expires) {
      const expiresAt = new Date(row.expires).getTime();
      if (Number.isNaN(expiresAt) || expiresAt - Date.now() <= SESSION_EXPIRY_SAFETY_MS) {
        return false;
      }
    }
    return true;
  }

  evict(id) {
    if (!id) return;
    this.sessionCache.delete(id);
    this.inflightLoads.delete(id);
  }

  evictShop(shop) {
    if (!shop) {
      this.sessionCache.clear();
      this.inflightLoads.clear();
      return;
    }
    for (const [id, entry] of this.sessionCache.entries()) {
      if (entry.row?.shop === shop || id === `offline_${shop}`) {
        this.sessionCache.delete(id);
      }
    }
    this.inflightLoads.delete(`offline_${shop}`);
  }

  async loadSession(id) {
    const cached = this.sessionCache.get(id);
    if (cached && Date.now() - cached.at < SESSION_CACHE_TTL_MS && this.isCacheableRow(cached.row)) {
      return this.rowToSession(cached.row);
    }
    if (cached) this.sessionCache.delete(id);

    let loadPromise = this.inflightLoads.get(id);
    if (!loadPromise) {
      loadPromise = this.getSessionTable()
        .findUnique({ where: { id } })
        .then((row) => {
          if (this.isCacheableRow(row)) {
            if (this.sessionCache.size >= SESSION_CACHE_MAX_SIZE && !this.sessionCache.has(id)) {
              const oldestKey = this.sessionCache.keys().next().value;
              if (oldestKey !== undefined) this.sessionCache.delete(oldestKey);
            }
            this.sessionCache.set(id, { row, at: Date.now() });
          }
          return row;
        })
        .finally(() => {
          if (this.inflightLoads.get(id) === loadPromise) {
            this.inflightLoads.delete(id);
          }
        });
      this.inflightLoads.set(id, loadPromise);
    }

    const row = await loadPromise;
    if (!row) return undefined;
    return this.rowToSession(row);
  }

  async storeSession(session) {
    this.evict(session?.id);
    const result = await super.storeSession(session);
    this.evict(session?.id);
    return result;
  }

  async deleteSession(id) {
    this.evict(id);
    return super.deleteSession(id);
  }

  async deleteSessions(ids) {
    if (Array.isArray(ids)) {
      for (const id of ids) this.evict(id);
    }
    return super.deleteSessions(ids);
  }
}

const MAKE_WEBHOOK_URL = "https://hook.us2.make.com/dnccut3zbkuttmef8ak5587ra6q9exqb";
// ponytail: per server instance, so a shop costs one Admin API query per server start, not per page load.
const installChecked = new Set();

const SHOP_FIELDS = `
  id name email contactEmail myshopifyDomain shopOwnerName createdAt
  primaryDomain { host }
  plan { publicDisplayName }
  shopAddress { country phone }
`;

// The store details every Make event carries, plus the event's own fields.
const makePayload = (s, fields) => ({
  app_name: "Countless Options",
  shop_id: s.id.split("/").pop(),
  shop_name: s.name,
  shop_email: s.email,
  shop_phone: s.shopAddress?.phone || "Not provided",
  shop_domain: s.myshopifyDomain,
  domain: s.primaryDomain?.host,
  plan_name: s.plan?.publicDisplayName,
  country: s.shopAddress?.country,
  shop_owner: s.shopOwnerName,
  customer_email: s.contactEmail,
  created_at: new Date(s.createdAt).toLocaleString("en-US", { timeZone: "UTC", dateStyle: "long", timeStyle: "medium" }),
  // Same fields as the other apps' events, in case the Make scenario maps them.
  credits_before: "0",
  credits_purchased: "N/A",
  credits_after: "0",
  purchase_name: "N/A",
  purchase_status: "N/A",
  ...fields,
});

// Posts one event to the Make scenario (which emails the merchant). Throws if Make doesn't accept it.
async function sendToMake(tag, shop, payload) {
  console.log(`[${tag}] ${shop}: sending to Make`, payload);
  const res = await fetch(MAKE_WEBHOOK_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(10_000), // a slow Make can't hold up the page
  });
  const answer = await res.text();
  if (!res.ok) throw new Error(`Make answered ${res.status} "${answer}"`);
  console.log(`[${tag}] ${shop}: OK, Make answered ${res.status} "${answer}"`);
}

// Tells the Make scenario about a new install, once per installation.
// Called from afterAuth and from the admin layout loader (routes/app.jsx), so it doesn't depend on
// a token exchange happening. The "already sent" marker is an app-data metafield on the app
// installation, holding the installation's id: a reinstall is a new installation without it, even
// when the app/uninstalled webhook never arrived. No database needed.
// Logs each step; never throws, because an afterAuth error would fail the merchant's install.
export async function notifyInstall(admin, shop) {
  if (installChecked.has(shop)) return;
  installChecked.add(shop);
  try {
    console.log(`[INSTALL] ${shop}: checking whether this installation was sent to Make`);
    const response = await admin.graphql(
      `#graphql
      query InstallShopInfo {
        currentAppInstallation {
          id
          notified: metafield(namespace: "$app", key: "install_notified") { value }
        }
        shop { ${SHOP_FIELDS} }
      }`,
    );
    const { data, errors } = await response.json();
    const installation = data?.currentAppInstallation;
    const s = data?.shop;
    if (!installation || !s) throw new Error(`no shop info from Shopify: ${JSON.stringify(errors)}`);
    if (installation.notified?.value === installation.id) {
      console.log(`[INSTALL] ${shop}: already sent to Make for this installation. Nothing to do.`);
      return;
    }
    await sendToMake("INSTALL", shop, makePayload(s, { event: "App Installed" }));

    // ponytail: if this step fails after Make got the data, the next try sends it to Make again.
    const marked = await admin.graphql(
      `#graphql
      mutation MarkInstallNotified($ownerId: ID!, $value: String!) {
        metafieldsSet(metafields: [{ ownerId: $ownerId, namespace: "$app", key: "install_notified", type: "single_line_text_field", value: $value }]) {
          userErrors { field message }
        }
      }`,
      { variables: { ownerId: installation.id, value: installation.id } },
    );
    const userErrors = (await marked.json()).data?.metafieldsSet?.userErrors;
    if (userErrors?.length) throw new Error(`could not save the "sent" marker: ${JSON.stringify(userErrors)}`);
    console.log(`[INSTALL] ${shop}: marked as sent. Done.`);
  } catch (error) {
    installChecked.delete(shop); // try again on the next admin page load
    console.error(`[INSTALL] ${shop}: FAILED, will try again on the next admin page load:`, error);
  }
}

// Tells the Make scenario a merchant subscribed to Unlimited (they just approved the charge).
// Never throws: the subscription is already active, so a Make problem is only logged.
export async function notifySubscription(admin, shop) {
  try {
    const response = await admin.graphql(
      `#graphql
      query SubscriptionShopInfo { shop { ${SHOP_FIELDS} } }`,
    );
    const s = (await response.json()).data?.shop;
    if (!s) throw new Error("no shop info from Shopify");
    await sendToMake(
      "SUBSCRIPTION",
      shop,
      makePayload(s, {
        event: "subscription_approved",
        purchase_name: PLAN_PRO,
        purchase_status: "PRO PLAN ACTIVATED",
        subscription_plan: PLAN_PRO,
        subscription_price: `$${PRO_PRICE} / month`,
      }),
    );
  } catch (error) {
    console.error(`[SUBSCRIPTION] ${shop}: FAILED to tell Make:`, error);
  }
}

const shopify = shopifyApp({
  apiKey: process.env.SHOPIFY_API_KEY,
  apiSecretKey: process.env.SHOPIFY_API_SECRET || "",
  apiVersion: ApiVersion.July26,
  scopes: process.env.SCOPES?.split(","),
  appUrl,
  authPathPrefix: "/auth",
  sessionStorage: new SessionStorage(prisma),
  distribution: AppDistribution.AppStore,
  // The paid plan. Free needs no subscription: it's every shop's default.
  // The Plans page requests and cancels it; billing.server.js reads and reconciles it.
  billing: {
    "The Elevate": {
      lineItems: [
        {
          amount: PRO_PRICE,
          currencyCode: "USD",
          interval: BillingInterval.Every30Days,
        },
      ],
    },
    [PLAN_PRO]: {
      lineItems: [
        {
          amount: PRO_PRICE,
          currencyCode: "USD",
          interval: BillingInterval.Every30Days,
        },
      ],
    },
    Unlimited: {
      lineItems: [
        {
          amount: PRO_PRICE,
          currencyCode: "USD",
          interval: BillingInterval.Every30Days,
        },
      ],
    },
  },
  future: {
    expiringOfflineAccessTokens: true,
  },
  hooks: {
    // Every (re)install runs this: forget the shop's earlier check, since a reinstall is a new installation.
    afterAuth: ({ admin, session }) => {
      installChecked.delete(session.shop);
      shopify.sessionStorage.evictShop?.(session.shop);
      return notifyInstall(admin, session.shop);
    },
  },
  ...(process.env.SHOP_CUSTOM_DOMAIN
    ? { customShopDomains: [process.env.SHOP_CUSTOM_DOMAIN] }
    : {}),
});

export default shopify;
export const apiVersion = ApiVersion.July26;
export const addDocumentResponseHeaders = shopify.addDocumentResponseHeaders;
export const authenticate = shopify.authenticate;
export const unauthenticated = shopify.unauthenticated;
export const login = shopify.login;
export const registerWebhooks = shopify.registerWebhooks;
export const sessionStorage = shopify.sessionStorage;
export const evictCachedSession = (id) => shopify.sessionStorage.evict?.(id);
export const evictCachedSessionsForShop = (shop) => shopify.sessionStorage.evictShop?.(shop);
