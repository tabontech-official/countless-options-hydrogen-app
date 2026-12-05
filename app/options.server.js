import prisma from "./db.server";
import { forgetPlan, getEntitledProductIds, productLimit, productsWithOptions } from "./billing.server";
import { METAFIELD_TYPES, appliesTo, hasPrices, mergeFields, rulesOf, rulesSearch } from "./options";
import { invalidateShopRuleCache, recordProductSyncStates, WEBHOOK_STATUS } from "./webhook-queue.server";

export const BLOCK_HANDLE = "product_options";
export const EMBED_HANDLE = "product_options_embed";

// Shopify can answer with status 200, `errors` and no `data`. A throttled query is tried again after a
// pause; anything else throws the reason here, so the caller doesn't fail later on undefined.
export async function gql(admin, query, variables) {
  for (let attempt = 1; ; attempt++) {
    const res = await admin.graphql(query, { variables });
    const { data, errors } = await res.json();
    if (data) return data;
    const throttled = errors?.some((e) => e.extensions?.code === "THROTTLED");
    if (!throttled || attempt === 4) throw new Error(`Shopify GraphQL: ${errors?.map((e) => e.message).join("; ") || "no data"}`);
    await new Promise((resolve) => setTimeout(resolve, 1000 * attempt)); // give the query-cost bucket time to refill
  }
}

const chunks = (list, size) =>
  Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size));

// Key-order-insensitive JSON equality: Shopify may hand a json metafield back with its keys reordered.
export const canonical = (value) =>
  JSON.stringify(value, (_, v) =>
    v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v,
  );

// Rewrites each product's `$app.options` metafield from every ACTIVE set that applies to it:
// picked by hand, or matched by the set's rules against the product's current tags, vendor,
// type, status, category, collections, publications (sales channels and catalogs) and metafields.
// Call with every product whose sets may have changed (old and new).
// Only products whose options actually change are written, so the products/update webhook our
// own write triggers finds nothing to do and stops there. Rule-based sets also get their
// matches recorded in OptionSetProduct, so a collection change knows which products to recheck.
// The plan caps how many products may have options (billing.server.js): past it, products that
// would get options for the first time don't; products that have them keep them. The plan is only
// looked up when some product would get options for the first time; `limit` overrides it (tests).
// Returns how many products were left out. Throws PlanUnknownError if the plan can't be checked,
// so a webhook is retried and a save shows "Try again" instead of guessing.
// ponytail: DB is written before this runs; if Shopify fails, saving again re-syncs.
// ponytail: simultaneous syncs near the limit each see the same room and can pass it by a few;
// a per-shop lock would close that if it matters.
export async function syncProducts(admin, shop, productIds, limit) {
  const ids = [...new Set(productIds)];
  if (!ids.length) return 0;
  const sets = (
    await prisma.optionSet.findMany({
      where: { shop, status: "ACTIVE" },
      select: { id: true, fields: true, rules: true, products: { where: { productId: { in: ids } }, select: { productId: true } } },
      orderBy: { createdAt: "asc" },
    })
  ).map((s) => ({ ...s, rules: rulesOf(s.rules), has: new Set(s.products.map((p) => p.productId)) }));
  // Collections, sales channels and catalogs are checked with one field per ID the rules name.
  const named = (fields) => [
    ...new Set(sets.flatMap((s) => s.rules.conditions.filter((c) => fields.includes(c.field)).map((c) => c.value))),
  ];
  const collections = named(["collection"]);
  const publications = named(["channel", "catalog"]);
  const metafields = [
    ...new Set(sets.flatMap((s) => s.rules.conditions.filter((c) => c.field === "metafield" && c.key).map((c) => c.key))),
  ];
  // Every metafield read costs a point per product, and a query may cost at most 1,000.
  const batchSize = Math.max(1, Math.floor(750 / (3 + metafields.length)));

  const toSet = [];
  const toDelete = [];
  const writtenProducts = [];
  const matched = [];
  const unmatched = [];
  // Records which rule sets apply to a product and queues its write, if its options change.
  const settle = (product, applying, current) => {
    for (const s of sets.filter((s) => s.rules.mode !== "manual")) {
      const row = { optionSetId: s.id, productId: product.id };
      if (applying.includes(s) && !s.has.has(product.id)) matched.push(row);
      if (!applying.includes(s) && s.has.has(product.id)) unmatched.push(row);
    }
    const fields = mergeFields(applying.map((s) => s.fields));
    if (fields.length ? canonical(current) === canonical(fields) : !current) return;
    writtenProducts.push(product);
    if (fields.length) toSet.push({ ownerId: product.id, namespace: "$app", key: "options", type: "json", value: JSON.stringify(fields) });
    else toDelete.push({ ownerId: product.id, namespace: "$app", key: "options" });
  };
  const gaining = []; // products getting options for the first time
  let keeping = 0; // products here that keep theirs
  for (const batch of chunks(ids, batchSize)) {
    const data = await gql(
      admin,
      `#graphql
      query ProductFacts($ids: [ID!]!${collections.map((_, i) => `, $c${i}: ID!`).join("")}${publications.map((_, i) => `, $p${i}: ID!`).join("")}${metafields.map((_, i) => `, $n${i}: String!, $k${i}: String!`).join("")}) {
        nodes(ids: $ids) {
          ... on Product {
            id tags vendor productType status category { id }
            ${collections.map((_, i) => `c${i}: inCollection(id: $c${i})`).join(" ")}
            ${publications.map((_, i) => `p${i}: publishedOnPublication(publicationId: $p${i})`).join(" ")}
            ${metafields.map((_, i) => `m${i}: metafield(namespace: $n${i}, key: $k${i}) { jsonValue }`).join(" ")}
            options: metafield(namespace: "$app", key: "options") { value }
          }
        }
      }`,
      {
        ids: batch,
        ...Object.fromEntries(collections.map((id, i) => [`c${i}`, id])),
        ...Object.fromEntries(publications.map((id, i) => [`p${i}`, id])),
        ...Object.fromEntries(
          metafields.flatMap((key, i) => {
            const at = key.lastIndexOf(".");
            return [[`n${i}`, key.slice(0, at)], [`k${i}`, key.slice(at + 1)]];
          }),
        ),
      },
    );
    // Deleted products (and IDs from other shops) come back null and are skipped.
    for (const product of data.nodes.filter((p) => p?.id)) {
      product.collections = collections.filter((_, i) => product[`c${i}`]);
      product.publications = publications.filter((_, i) => product[`p${i}`]);
      product.metafields = Object.fromEntries(metafields.map((key, i) => [key, product[`m${i}`]?.jsonValue ?? null]));
      const applying = sets.filter((s) => (s.rules.mode === "manual" ? s.has.has(product.id) : appliesTo(s.rules, product)));
      const current = product.options && JSON.parse(product.options.value);
      const gets = mergeFields(applying.map((s) => s.fields)).length > 0;
      if (gets && !current) gaining.push([product, applying]);
      else {
        if (gets) keeping++;
        settle(product, applying, current);
      }
    }
  }
  // Room under the limit: products outside this sync that have options use it first, then the ones
  // here that keep theirs. Before leaving anything out, the plan is read fresh: another server may
  // still hold the Free answer from before an upgrade.
  let room = Infinity;
  if (gaining.length) {
    let cap = limit ?? (await productLimit(admin, shop, { maxAge: 30_000 }));
    if (cap !== Infinity) {
      const inSync = new Set(ids);
      const used = (await productsWithOptions(shop)).filter((id) => !inSync.has(id)).length + keeping;
      if (limit === undefined && used + gaining.length > cap) cap = await productLimit(admin, shop, { maxAge: 0 });
      room = cap - used;
    }
  }
  let skipped = 0;
  for (const [product, applying] of gaining) {
    if (room > 0) {
      room--;
      settle(product, applying, null);
    } else {
      skipped++;
      settle(product, [], null); // drops any stale rule match recorded for it
    }
  }
  if (skipped) console.log(`[PLAN] ${shop}: ${skipped} products didn't get options; the Free plan's limit is reached`);

  // Record sync fingerprints BEFORE calling Shopify metafield mutations so self-triggered
  // products/update webhook echoes arriving immediately are recognized on any serverless instance.
  if (writtenProducts.length) {
    await recordProductSyncStates(shop, writtenProducts).catch((err) =>
      console.warn("[SYNC] Couldn't record product sync state:", err?.message),
    );
  }

  // Both mutations accept at most 25 metafields per call.
  for (const metafields of chunks(toSet, 25)) {
    const data = await gql(
      admin,
      `#graphql
      mutation SetProductOptions($metafields: [MetafieldsSetInput!]!) {
        metafieldsSet(metafields: $metafields) { userErrors { field message } }
      }`,
      { metafields },
    );
    const [error] = data.metafieldsSet.userErrors;
    if (error) throw new Error(`Couldn't update products: ${error.message}`);
  }
  for (const metafields of chunks(toDelete, 25)) {
    const data = await gql(
      admin,
      `#graphql
      mutation ClearProductOptions($metafields: [MetafieldIdentifierInput!]!) {
        metafieldsDelete(metafields: $metafields) { userErrors { field message } }
      }`,
      { metafields },
    );
    const [error] = data.metafieldsDelete.userErrors;
    if (error) throw new Error(`Couldn't update products: ${error.message}`);
  }

  // Recorded only once the store is updated, so the records always describe what's live.
  if (matched.length) await prisma.optionSetProduct.createMany({ data: matched, skipDuplicates: true });
  if (unmatched.length) {
    // Group by optionSetId so Postgres uses the composite PK index instead of a huge OR list.
    const bySet = new Map();
    for (const row of unmatched) {
      let list = bySet.get(row.optionSetId);
      if (!list) bySet.set(row.optionSetId, (list = []));
      list.push(row.productId);
    }
    for (const [optionSetId, productIds] of bySet) {
      for (const batch of chunks(productIds, 500)) {
        await prisma.optionSetProduct.deleteMany({ where: { optionSetId, productId: { in: batch } } });
      }
    }
  }
  return skipped;
}

// Option prices are charged by the cart transform function (extensions/product-options-pricing),
// which expands a priced cart line into the product plus a hidden "Option add-ons" variant.
// Idempotent: checks Shopify first, so it repairs a deleted add-on or a reinstalled app.
export async function ensurePricing(admin) {
  const state = await gql(
    admin,
    `#graphql
    query PricingSetup {
      cartTransforms(first: 1) {
        nodes { id addonVariant: metafield(namespace: "$app", key: "addon_variant") { value } }
      }
    }`,
  );
  const transform = state.cartTransforms.nodes[0];
  let variantId = transform?.addonVariant?.value;
  if (variantId) {
    const found = await gql(
      admin,
      `#graphql
      query AddonVariant($id: ID!) { productVariant(id: $id) { id } }`,
      { id: variantId },
    );
    if (found.productVariant) return;
  }

  // Reuse the add-on product from an earlier setup (the transform goes when the app is
  // uninstalled; the product stays).
  const existing = await gql(
    admin,
    `#graphql
    query ExistingAddon { products(first: 1, query: "tag:product-options-addon") { nodes { variants(first: 1) { nodes { id } } } } }`,
  );
  variantId = existing.products.nodes[0]?.variants.nodes[0]?.id;
  if (variantId) return linkAddon(admin, transform, variantId);

  const created = await gql(
    admin,
    `#graphql
    mutation CreateAddonProduct($product: ProductCreateInput!) {
      productCreate(product: $product) {
        product { id variants(first: 1) { nodes { id } } }
        userErrors { field message }
      }
    }`,
    // Unlisted: hidden from search, collections and recommendations, but sellable in checkout.
    { product: { title: "Option add-ons", status: "UNLISTED", productType: "Product options", tags: ["product-options-addon"] } },
  );
  assertNoErrors(created.productCreate);
  const product = created.productCreate.product;
  variantId = product.variants.nodes[0].id;

  const variant = await gql(
    admin,
    `#graphql
    mutation SetupAddonVariant($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
      productVariantsBulkUpdate(productId: $productId, variants: $variants) { userErrors { field message } }
    }`,
    { productId: product.id, variants: [{ id: variantId, price: "0.00", inventoryItem: { tracked: false, requiresShipping: false } }] },
  );
  assertNoErrors(variant.productVariantsBulkUpdate);

  // Checkout checks that every bundle part is available on the Online Store channel.
  const publications = await gql(
    admin,
    `#graphql
    query Publications { publications(first: 25) { nodes { id catalog { title } } } }`,
  );
  const onlineStore = publications.publications.nodes.find((p) => p.catalog?.title === "Online Store");
  if (onlineStore) {
    const published = await gql(
      admin,
      `#graphql
      mutation PublishAddon($id: ID!, $input: [PublicationInput!]!) {
        publishablePublish(id: $id, input: $input) { userErrors { field message } }
      }`,
      { id: product.id, input: [{ publicationId: onlineStore.id }] },
    );
    assertNoErrors(published.publishablePublish);
  }
  await linkAddon(admin, transform, variantId);
}

// Points the cart transform at the add-on variant, creating the transform if it's missing.
async function linkAddon(admin, transform, variantId) {
  const metafield = { namespace: "$app", key: "addon_variant", type: "single_line_text_field", value: variantId };
  if (transform) {
    const data = await gql(
      admin,
      `#graphql
      mutation SetAddonVariant($metafields: [MetafieldsSetInput!]!) {
        metafieldsSet(metafields: $metafields) { userErrors { field message } }
      }`,
      { metafields: [{ ...metafield, ownerId: transform.id }] },
    );
    assertNoErrors(data.metafieldsSet);
  } else {
    // blockOnFailure false: if the function ever fails, checkout still works (without option charges).
    const data = await gql(
      admin,
      `#graphql
      mutation CreatePricingTransform($metafields: [MetafieldInput!]) {
        cartTransformCreate(functionHandle: "product-options-pricing", blockOnFailure: false, metafields: $metafields) {
          cartTransform { id }
          userErrors { field message }
        }
      }`,
      { metafields: [metafield] },
    );
    assertNoErrors(data.cartTransformCreate);
  }
}

// Everything the app stores for a shop: option sets (their product links go with them, onDelete
// Cascade), sessions, billing state, sync suppression state, and queued webhook jobs.
// One transaction, so an erase never stops halfway.
// On app/uninstalled (eraseAll: false): cancels active queued jobs and stamps ShopEventState.uninstalledAt
// so stale pre-uninstall webhooks arriving late are rejected.
// On shop/redact (eraseAll: true): deletes all WebhookJob and ShopEventState rows completely.
export async function eraseShopData(shop, { uninstalledAt = new Date(), eraseAll = false } = {}) {
  const operations = [
    prisma.optionSet.deleteMany({ where: { shop } }),
    prisma.session.deleteMany({ where: { shop } }),
  ];
  if (prisma?.shopBilling) {
    operations.push(prisma.shopBilling.deleteMany({ where: { shop } }));
  }
  if (prisma?.productSyncState) {
    operations.push(prisma.productSyncState.deleteMany({ where: { shop } }));
  }
  if (eraseAll) {
    if (prisma?.webhookJob) operations.push(prisma.webhookJob.deleteMany({ where: { shop } }));
    if (prisma?.shopEventState) operations.push(prisma.shopEventState.deleteMany({ where: { shop } }));
  } else {
    if (prisma?.webhookJob) {
      operations.push(
        prisma.webhookJob.updateMany({
          where: { shop, status: { in: [WEBHOOK_STATUS.PENDING, WEBHOOK_STATUS.PROCESSING] } },
          data: {
            status: WEBHOOK_STATUS.CANCELLED,
            lockedAt: null,
            lockedBy: null,
            completedAt: uninstalledAt,
            lastError: "Cancelled on shop uninstall",
          },
        }),
      );
    }
    if (prisma?.shopEventState) {
      operations.push(
        prisma.shopEventState.upsert({
          where: { shop },
          create: { shop, uninstalledAt },
          update: { uninstalledAt },
        }),
      );
    }
  }
  await prisma.$transaction(operations);
  invalidateShopRuleCache(shop);
  forgetPlan(shop); // this server instance's memory of the old plan goes too: a reinstall starts on Free
  pricingChecked.delete(shop);
}

// Option prices are only charged while the cart transform exists, and Shopify deletes it when the
// app is uninstalled. Called when the admin opens, so a reinstall (or any other loss) repairs
// itself instead of checkout quietly charging the bare product price.
// ponytail: at most every 10 minutes per shop per server instance.
const pricingChecked = new Map();
export async function repairPricing(admin, shop) {
  if (Date.now() - (pricingChecked.get(shop) ?? 0) < 10 * 60 * 1000) return;
  pricingChecked.set(shop, Date.now());
  const sets = await prisma.optionSet.findMany({ where: { shop, status: "ACTIVE" }, select: { fields: true } });
  if (sets.some((s) => hasPrices(s.fields))) await ensurePricing(admin);
}

function assertNoErrors(result) {
  const [error] = result.userErrors;
  if (error) throw new Error(`Couldn't set up option pricing: ${error.message}`);
}

export async function getShopCurrency(admin) {
  const data = await gql(
    admin,
    `#graphql
    query ShopCurrency { shop { currencyCode } }`,
  );
  return data.shop.currencyCode;
}

// IDs of the products a set's rules match today, from an Admin product search (empty for
// hand-picked sets). syncProducts re-checks each one with appliesTo.
// ponytail: walks every page in the request, fine to a few thousand products; move to a bulk
// operation if stores with tens of thousands of products use "All products".
export async function ruleMatches(admin, rules) {
  const usesMetafields = rulesOf(rules).conditions.some((c) => c.field === "metafield");
  const searchable = usesMetafields ? searchableKeys(await productMetafieldDefinitions(admin)) : undefined;
  const { query, exact } = rulesSearch(rules, searchable);
  if (!query) return { ids: [], exact };
  const ids = [];
  let after = null;
  do {
    const data = await gql(
      admin,
      `#graphql
      query RuleMatches($query: String!, $after: String) {
        products(first: 250, after: $after, query: $query) {
          nodes { id }
          pageInfo { hasNextPage endCursor }
        }
      }`,
      { query, after },
    );
    ids.push(...data.products.nodes.map((p) => p.id));
    after = data.products.pageInfo.hasNextPage ? data.products.pageInfo.endCursor : null;
  } while (after);
  // exact: false when Shopify can't search on a condition's metafield, so `ids` has extra products.
  return { ids, exact };
}

// Re-applies every active option set, e.g. after an upgrade, so products the Free plan left out get options.
export async function applyAllSets(admin, shop) {
  const sets = await prisma.optionSet.findMany({
    where: { shop, status: "ACTIVE" },
    select: { rules: true, products: { select: { productId: true } } },
  });
  const ids = sets.flatMap((s) => s.products.map((p) => p.productId));
  for (const s of sets) ids.push(...(await ruleMatches(admin, s.rules)).ids);
  // Fresh: another server may still hold the Free answer from just before the upgrade.
  return syncProducts(admin, shop, ids, await productLimit(admin, shop, { maxAge: 0 }));
}

// Enforces the 100-product Free entitlement when a store with >100 products downgrades to Free.
// Retains all configurations in Prisma, while removing storefront options from products beyond 100.
export async function enforceFreeDowngrade(admin, shop) {
  const sets = await prisma.optionSet.findMany({
    where: { shop, status: "ACTIVE" },
    select: { rules: true, products: { select: { productId: true } } },
  });
  const allIds = sets.flatMap((s) => s.products.map((p) => p.productId));
  for (const s of sets) allIds.push(...(await ruleMatches(admin, s.rules)).ids);
  const uniqueIds = [...new Set(allIds)];
  if (uniqueIds.length <= 100) {
    return syncProducts(admin, shop, uniqueIds, 100);
  }

  const entitledIds = new Set(await getEntitledProductIds(shop, 100));
  const disabledIds = uniqueIds.filter((id) => !entitledIds.has(id));

  // Sync options on the 100 entitled products
  await syncProducts(admin, shop, Array.from(entitledIds), 100);

  // Clear options on disabled products
  if (disabledIds.length) {
    const toDelete = disabledIds.map((id) => ({ ownerId: id, namespace: "$app", key: "options" }));
    for (const metafields of chunks(toDelete, 25)) {
      const data = await gql(
        admin,
        `#graphql
        mutation ClearProductOptions($metafields: [MetafieldIdentifierInput!]!) {
          metafieldsDelete(metafields: $metafields) { userErrors { field message } }
        }`,
        { metafields },
      );
      const [error] = data.metafieldsDelete.userErrors;
      if (error) console.warn(`Couldn't clear disabled product options: ${error.message}`);
    }
  }
}

// The store's product metafield definitions (not an app's own "app--" namespace). Types a
// condition can't compare come back `disabled`, so the merchant sees why theirs can't be picked.
// `searchable`: Shopify's product search can filter on it.
// ponytail: first 250; a store has at most 256 merchant definitions per resource.
export async function productMetafieldDefinitions(admin) {
  const data = await gql(
    admin,
    `#graphql
    query ProductMetafieldDefinitions {
      metafieldDefinitions(ownerType: PRODUCT, first: 250) {
        nodes {
          name namespace key type { name }
          validations { name value }
          capabilities { adminFilterable { status } }
        }
      }
    }`,
  );
  return data.metafieldDefinitions.nodes
    .filter((d) => !d.namespace.startsWith("app--"))
    .map((d) => {
      const supported = Object.hasOwn(METAFIELD_TYPES, d.type.name);
      // A definition limited to a list of choices offers those, like Shopify's own field.
      let choices = null;
      try {
        choices = JSON.parse(d.validations.find((v) => v.name === "choices")?.value ?? "null");
      } catch {
        // Not a list: type the value instead.
      }
      // Metaobject references name the definition their entries come from.
      const source = d.validations.find((v) => v.name === "metaobject_definition_id")?.value;
      return {
        value: `${d.namespace}.${d.key}`,
        label: supported ? d.name : `${d.name} (${d.type.name.replaceAll("_", " ")}: not supported)`,
        type: d.type.name,
        searchable: d.capabilities?.adminFilterable?.status === "FILTERABLE",
        ...(source && { source }),
        ...(!supported && { disabled: true }),
        ...(Array.isArray(choices) && { choices: choices.map(String) }),
      };
    })
    .sort((a, b) => Boolean(a.disabled) - Boolean(b.disabled));
}
export const searchableKeys = (definitions) => new Set(definitions.filter((d) => d.searchable).map((d) => d.value));

// Current title + thumbnail for product GIDs. Only this shop's existing products come back,
// so it doubles as validation of IDs sent by the browser.
export async function getProducts(admin, ids) {
  if (!ids.length) return [];
  const data = await gql(
    admin,
    `#graphql
    query OptionSetProducts($ids: [ID!]!) {
      nodes(ids: $ids) {
        ... on Product {
          id
          title
          featuredMedia { preview { image { url(transform: { maxWidth: 120, maxHeight: 120 }) } } }
        }
      }
    }`,
    { ids },
  );
  return data.nodes
    .filter((p) => p?.id)
    .map((p) => ({ id: p.id, title: p.title, image: p.featuredMedia?.preview?.image?.url ?? null }));
}

function isEmbedEnabledInSettings(content, handle) {
  try {
    // Shopify starts settings_data.json with a /* … */ comment.
    const settings = JSON.parse(content.replace(/^\s*\/\*[\s\S]*?\*\//, ""));
    const blocks = Object.values(settings.current?.blocks ?? {});
    return blocks.some((b) => String(b.type).includes(`/blocks/${handle}/`) && !b.disabled);
  } catch {
    return false;
  }
}

// Whether the published theme has either the Product options app block in its default product
// template or the Manual placement app embed switched on (for legacy themes and custom forms).
// ponytail: checks templates/product.json only; alternate product templates aren't scanned.
export async function isBlockInTheme(admin) {
  try {
    const data = await gql(
      admin,
      `#graphql
      query ProductTemplate {
        themes(first: 1, roles: [MAIN]) {
          nodes {
            files(filenames: ["templates/product.json", "config/settings_data.json"], first: 2) {
              nodes { filename body { ... on OnlineStoreThemeFileBodyText { content } } }
            }
          }
        }
      }`,
    );
    const files = data.themes.nodes[0]?.files.nodes ?? [];
    const template = files.find((f) => f.filename === "templates/product.json")?.body?.content ?? "";
    if (template.includes(`/blocks/${BLOCK_HANDLE}/`)) return true;
    const settings = files.find((f) => f.filename === "config/settings_data.json")?.body?.content ?? "";
    return isEmbedEnabledInSettings(settings, EMBED_HANDLE);
  } catch (error) {
    console.error("Theme check failed", error);
    return false;
  }
}

// Products in the store, not counting the hidden "Option add-ons" product.
export async function countProducts(admin) {
  const data = await gql(
    admin,
    `#graphql
    query StoreProductCount { productsCount(query: "-tag:product-options-addon", limit: null) { count } }`,
  );
  return data.productsCount.count;
}

// Opens the theme editor's App embeds with "Upload links" ready to switch on.
export const uploadLinksUrl = (shop) =>
  `https://${shop}/admin/themes/current/editor?context=apps&activateAppId=${process.env.SHOPIFY_API_KEY}/upload_links`;

// Opens the theme editor's App embeds with "Product options (Manual)" ready to switch on.
export const manualEmbedUrl = (shop) =>
  `https://${shop}/admin/themes/current/editor?context=apps&activateAppId=${process.env.SHOPIFY_API_KEY}/${EMBED_HANDLE}`;

// Whether the live theme has the "Upload links" embed switched on (settings_data.json lists
// enabled app embeds under current.blocks).
export async function uploadLinksEnabled(admin) {
  const data = await gql(
    admin,
    `#graphql
    query LiveThemeSettings {
      themes(first: 1, roles: [MAIN]) {
        nodes { files(filenames: ["config/settings_data.json"]) { nodes { body { ... on OnlineStoreThemeFileBodyText { content } } } } }
      }
    }`,
  );
  const content = data?.themes.nodes[0]?.files.nodes[0]?.body?.content ?? "";
  return isEmbedEnabledInSettings(content, "upload_links");
}

// The app's App Store listing (set APP_STORE_URL once it's live); until then, a Shopify App Store
// search that finds it. Public pages link here instead of asking for a store address.
export const appStoreUrl = () => process.env.APP_STORE_URL || "https://apps.shopify.com/search?q=Countless%20Options";

export const themeEditorUrl = (shop) =>
  `https://${shop}/admin/themes/current/editor?template=product&addAppBlockId=${process.env.SHOPIFY_API_KEY}/${BLOCK_HANDLE}&target=mainSection`;

const dateFormat = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric" });

// Rows for the option sets table (dashboard + index page).
export async function listOptionSets(shop, take) {
  const sets = await prisma.optionSet.findMany({
    where: { shop },
    orderBy: { updatedAt: "desc" },
    take,
    include: { _count: { select: { products: true } } },
  });
  return sets.map((s) => ({
    id: s.id,
    name: s.name,
    status: s.status,
    fieldCount: s.fields.length,
    fieldNames: s.fields.map((f) => f.label).filter(Boolean),
    priced: hasPrices(s.fields),
    productCount: s._count.products,
    updatedAt: dateFormat.format(s.updatedAt),
  }));
}
