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

// Shopify's default PrismaSessionStorage runs a blocking pollForTable() in its constructor with
// a 5-second sleep interval. On serverless (Vercel), cold starts and serverless suspend cause
// this initial check to fail or time out, permanently throwing MissingSessionStorageError for
// all subsequent requests. In production, the Session table already exists; we bypass the
// synthetic polling gate and let Prisma execute queries directly with its native connection pool.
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
