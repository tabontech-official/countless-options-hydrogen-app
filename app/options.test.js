// Run: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { UPLOAD_ACCEPT, appliesTo, hasPrices, mergeFields, rulesQuery, rulesSearch, uploadMimeType, validateOptionSet } from "./options.js";
import { priceSelection } from "../extensions/product-options-pricing/src/pricing.js";

const field = (over) => ({ id: "f1", type: "text", label: "Engraving", ...over });

test("embedded GraphQL starts on the line after #graphql", () => {
  // `#` comments run to the end of the line, so `#graphql query X { ... }` on one line
  // sends Shopify an empty document ("syntax error, unexpected end of file").
  const dir = new URL(".", import.meta.url);
  for (const file of readdirSync(dir, { recursive: true }).filter((f) => /\.jsx?$/.test(f) && !f.endsWith(".test.js"))) {
    assert.doesNotMatch(readFileSync(new URL(file.replaceAll("\\", "/"), dir), "utf8"), /`#graphql[^\r\n`]/, file);
  }
});

test("accepts a valid set and cleans it", () => {
  const { errors, data } = validateOptionSet({
    name: "  Gift options ",
    status: "DRAFT",
    fields: [
      field({ maxLength: "20", placeholder: "Your text", choices: [{ label: "x" }] }),
      field({ id: "f2", type: "swatch", label: "Color", choices: [{ label: "Red", color: "#FF0000" }, { label: "red", color: "#00ff00" }, { label: "" }] }),
    ],
    productIds: ["gid://shopify/Product/1", "gid://shopify/Product/1", "gid://shopify/Order/2", "nope"],
  });
  assert.deepEqual(errors, []);
  assert.equal(data.name, "Gift options");
  assert.equal(data.status, "DRAFT");
  assert.deepEqual(data.fields[0], { id: "f1", type: "text", label: "Engraving", required: false, placeholder: "Your text", maxLength: 20 });
  assert.deepEqual(data.fields[1].choices, [{ label: "Red", color: "#ff0000" }]); // deduped, blanks dropped, color normalized
  assert.deepEqual(data.productIds, ["gid://shopify/Product/1"]);
});

test("reports merchant-readable errors", () => {
  const { errors } = validateOptionSet({
    name: " ",
    fields: [
      field({ label: "" }),
      field({ label: "Size" }),
      field({ label: "size" }),
      field({ label: "_hidden" }),
      field({ type: "select", label: "Pick", choices: [] }),
      field({ type: "swatch", label: "Shade", choices: [{ label: "Blue", color: "blue" }] }),
      field({ type: "bogus", label: "Fallback" }),
    ],
  });
  assert.deepEqual(errors, [
    "Give this option set a name.",
    "Question 1 (Short text) has no question text. Type the question customers will see.",
    'Two questions are called "size". Each question needs its own wording.',
    '"_hidden" can\'t start with "_" or contain [ ].',
    '"Pick" needs at least one choice.',
    '"Shade" has a swatch without a valid color.',
  ]);
  assert.deepEqual(validateOptionSet({}).errors, ["Give this option set a name.", "Add at least one question."]);
});

test("a single-choice question can open with a choice selected", () => {
  const pick = (over) => validateOptionSet({ name: "Set", fields: [field({ type: "select", label: "Size", choices: [{ label: "S" }, { label: "M" }], ...over })] }).data.fields[0].default;
  assert.equal(pick({ default: " M " }), "M");
  assert.equal(pick({ default: "XL" }), undefined, "only one of its choices");
  assert.equal(pick({ type: "checkboxes", default: "M" }), undefined, "not for checkboxes");
  assert.equal(pick({}), undefined);
});

test("says which question and box each error belongs to", () => {
  const { issues } = validateOptionSet({ name: "", fields: [field({ id: "a", type: "file", label: "" }), field({ id: "b", type: "select", label: "Pick", choices: [] })] });
  assert.deepEqual(
    issues.map(({ fieldId, input }) => [fieldId, input]),
    [[undefined, "name"], ["a", "label"], ["b", "choices"]],
  );
  assert.match(issues[1].message, /^Question 1 \(File upload\)/);

  const rules = { mode: "match", match: "all", conditions: [{ field: "tag", op: "is", value: "gold" }, { field: "collection", op: "is", value: "" }] };
  const [problem] = validateOptionSet({ name: "Set", fields: [field()], rules }).issues;
  assert.deepEqual(problem, { message: "Condition 2: choose a collection.", input: "products", condition: 1, fix: "Choose a collection" });
});

test("keeps prices and conditions, rejects bad ones", () => {
  const size = field({ id: "s", type: "radio", label: "Size", choices: [{ label: "Small", price: "" }, { label: "Large", price: "5.555" }] });
  const { errors, data } = validateOptionSet({
    name: "Priced",
    fields: [
      size,
      field({ id: "g", type: "checkbox", label: "Gift", price: "2" }),
      field({ id: "e", label: "Engraving", price: 10, condition: { fieldId: "s", values: ["Large", "Huge"] } }),
      field({ id: "w", label: "Wrap note", condition: { fieldId: "g", values: ["Yes"] } }),
    ],
  });
  assert.deepEqual(errors, []);
  assert.deepEqual(data.fields[0].choices, [{ label: "Small" }, { label: "Large", price: 5.56 }]);
  assert.equal(data.fields[1].price, 2);
  assert.deepEqual(data.fields[2].condition, { fieldId: "s", values: ["Large"] }); // unknown answers dropped
  assert.deepEqual(data.fields[3].condition, { fieldId: "g", values: ["Yes"] });
  assert.equal(hasPrices(data.fields), true);

  const bad = validateOptionSet({
    name: "Bad",
    fields: [
      field({ id: "a", label: "Below", condition: { fieldId: "b", values: ["Yes"] } }), // parent comes later
      field({ id: "b", type: "checkbox", label: "Later", price: -1 }),
      field({ id: "c", type: "select", label: "Pick", choices: [{ label: "X", price: "abc" }] }),
      field({ id: "d", label: "Orphan", condition: { fieldId: "c", values: ["Nope"] } }),
    ],
  });
  assert.deepEqual(bad.errors, [
    "\"Below\" depends on a question that's missing or placed below it.",
    "\"Later\" has a price that isn't between 0 and 100000.",
    "\"Pick\" has a price that isn't between 0 and 100000.",
    "\"Orphan\": choose which answer shows this question.",
  ]);
  assert.equal(hasPrices(validateOptionSet({ name: "Free", fields: [field()] }).data.fields), false);
});

test("number fields and 'charge for each' pricing", () => {
  const teeth = { id: "t", type: "number", label: "Teeth", integer: true, min: "0.5", max: "32.9", unit: " tooth " };
  const metal = { id: "m", type: "radio", label: "Metal", per: "t", choices: [{ label: "Silver", price: "20" }, { label: "Gold", price: "50" }] };
  const { errors, data } = validateOptionSet({ name: "Grillz", fields: [metal, teeth] }); // multiplier may come later
  assert.deepEqual(errors, []);
  assert.equal(data.fields[0].per, "t");
  assert.deepEqual(data.fields[1], { id: "t", type: "number", label: "Teeth", required: false, integer: true, min: 1, max: 32, unit: "tooth" });

  // A priced count always prices itself (4 teeth × $50), whatever the browser sent.
  for (const per of ["t", undefined, "m"]) {
    assert.equal(validateOptionSet({ name: "X", fields: [{ ...teeth, price: "50", per }] }).data.fields[0].per, "t");
  }

  const errorsFor = (overTeeth, overMetal = {}) =>
    validateOptionSet({ name: "X", fields: [{ ...metal, ...overMetal }, { ...teeth, ...overTeeth }] }).errors;
  assert.deepEqual(errorsFor({ max: "" }), ['"Teeth" needs a lowest and highest allowed number, because prices are multiplied by it.']);
  assert.deepEqual(errorsFor({ min: "" }), ['"Teeth" needs a lowest and highest allowed number, because prices are multiplied by it.']);
  assert.deepEqual(errorsFor({ min: "-2" }), [`"Teeth" can't go below 0, because prices are multiplied by it.`]);
  assert.deepEqual(errorsFor({ min: "40" }), [`"Teeth": the lowest allowed number can't be more than the highest.`]);
  assert.deepEqual(errorsFor({ min: "lots" }), [
    '"Teeth" needs lowest and highest allowed numbers between -1000000 and 1000000.',
    '"Teeth" needs a lowest and highest allowed number, because prices are multiplied by it.',
  ]);
  assert.deepEqual(errorsFor({ type: "text" }), ['"Metal" is charged for each unit of a number field that no longer exists.']);
  assert.deepEqual(errorsFor({}, { per: "gone" }), ['"Metal" is charged for each unit of a number field that no longer exists.']);
  // "For each" without any price is meaningless, so it's dropped instead of demanding limits.
  const free = validateOptionSet({ name: "X", fields: [{ ...metal, choices: [{ label: "Silver" }] }, { ...teeth, max: "" }] });
  assert.deepEqual(free.errors, []);
  assert.equal(free.data.fields[0].per, undefined);
});

test("follow-ups chain several levels deep", () => {
  const { errors, data } = validateOptionSet({
    name: "Grillz",
    fields: [
      { id: "d", type: "checkbox", label: "Diamonds", price: "10" },
      { id: "k", type: "radio", label: "Diamond type", condition: { fieldId: "d", values: ["Yes"] }, choices: [{ label: "Regular" }, { label: "VVS", price: "30" }] },
      { id: "s", type: "radio", label: "Setting", condition: { fieldId: "k", values: ["VVS"] }, choices: [{ label: "Prong" }, { label: "Bezel", price: "5" }] },
    ],
  });
  assert.deepEqual(errors, []);
  assert.deepEqual(data.fields.map((f) => f.condition?.fieldId), [undefined, "d", "k"]);
});

test("merges sets per product, first label wins", () => {
  const merged = mergeFields([[field({ id: "a" })], [field({ id: "b", label: "ENGRAVING" }), field({ id: "c", label: "Wrap" })]]);
  assert.deepEqual(merged.map((f) => f.id), ["a", "c"]);
});

test("every template is a valid option set", async () => {
  const { TEMPLATES, templateFields } = await import("./templates.js");
  for (const t of TEMPLATES) {
    const { errors } = validateOptionSet({ name: t.name, fields: templateFields(t) });
    assert.deepEqual(errors, [], t.id);
  }
});

test("file uploads: allowed types, saved like text, charged once when uploaded", () => {
  assert.equal(uploadMimeType("Logo.PNG"), "image/png");
  assert.equal(uploadMimeType("scan.heic"), "image/heic");
  assert.equal(uploadMimeType("form.pdf"), "application/pdf");
  assert.equal(uploadMimeType("Brief.DOCX"), "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
  assert.equal(uploadMimeType("sizes.xlsx"), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  for (const name of ["virus.exe", "page.html", "pdf", "no-extension", "x.constructor", undefined]) assert.equal(uploadMimeType(name), null, name);
  // The shared renderer's file picker offers exactly what the server accepts.
  const snippet = readFileSync(new URL("../extensions/product-options/snippets/product_options_fields.liquid", import.meta.url), "utf8");
  assert.ok(snippet.includes(`accept="${UPLOAD_ACCEPT}"`), "product_options_fields.liquid accept= is out of date");

  const { errors, data } = validateOptionSet({ name: "Artwork", fields: [field({ id: "u", type: "file", label: "Your artwork", price: "5" })] });
  assert.deepEqual(errors, []);
  assert.equal(data.fields[0].type, "file");
  assert.equal(data.fields[0].price, 5);

  const url = "https://cdn.shopify.com/s/files/1/0/files/logo.png?v=1";
  assert.equal(priceSelection(data.fields, { u: url }).total, 5);
  assert.deepEqual(priceSelection(data.fields, { u: url }).display, [{ label: "Your artwork", value: url }]);
  assert.equal(priceSelection(data.fields, {}).total, 0);
});

test("rules: pick products by tag, vendor or type, live", () => {
  const ring = { tags: ["Engraving", "Gold"], vendor: "Acme", productType: "Rings" };
  const mug = { tags: [], vendor: "Other", productType: "Mugs" };
  const rules = (conditions, match = "all") => ({ mode: "match", match, conditions });
  const tagIs = { field: "tag", op: "is", value: " engraving " };

  assert.equal(appliesTo(rules([tagIs]), ring), true, "tags match case-insensitively");
  assert.equal(appliesTo(rules([tagIs]), mug), false);
  assert.equal(appliesTo(rules([{ field: "tag", op: "not", value: "engraving" }]), mug), true);
  assert.equal(appliesTo(rules([tagIs, { field: "vendor", op: "is", value: "Other" }]), ring), false, "all must match");
  assert.equal(appliesTo(rules([tagIs, { field: "type", op: "is", value: "mugs" }], "any"), mug), true, "any may match");
  assert.equal(appliesTo({ mode: "all" }, mug), true);
  assert.equal(appliesTo({ mode: "all" }, { tags: ["product-options-addon"] }), false, "never the hidden add-on product");
  assert.equal(appliesTo({}, ring), false, "sets saved before rules are hand-picked");

  assert.equal(rulesQuery({}), null);
  assert.equal(rulesQuery({ mode: "all" }), "-tag:product-options-addon");
  assert.equal(
    rulesQuery(rules([{ field: "tag", op: "is", value: 'say "hi"' }, { field: "type", op: "not", value: "Mugs" }], "any")),
    '(tag:"say \\"hi\\"" OR -product_type:"Mugs") -tag:product-options-addon',
  );

  const save = (r, productIds = []) => validateOptionSet({ name: "Set", fields: [field()], rules: r, productIds });
  assert.deepEqual(save(rules([{ field: "nope", op: "??", value: " gold " }])).data.rules, {
    mode: "match",
    match: "all",
    conditions: [{ field: "tag", op: "is", value: "gold" }],
  });
  assert.match(save(rules([])).errors.join(), /Add a condition/);
  assert.match(save(rules([{ field: "tag", op: "is", value: "  " }])).errors.join(), /Condition 1: type a tag./);
  assert.deepEqual(save({ mode: "all" }, ["gid://shopify/Product/1"]).data.productIds, [], "rules replace hand-picked products");

  // Collections: matched by ID (from inCollection), searched as collection_id, shown by title.
  const summer = { field: "collection", op: "is", value: "gid://shopify/Collection/42", label: "Summer" };
  assert.equal(appliesTo(rules([summer]), { ...ring, collections: ["gid://shopify/Collection/42"] }), true);
  assert.equal(appliesTo(rules([summer]), { ...ring, collections: [] }), false);
  assert.equal(appliesTo(rules([{ ...summer, op: "not" }]), mug), true, "no collections known means not in it");
  assert.equal(rulesQuery(rules([{ ...summer, op: "not" }])), "(-collection_id:42) -tag:product-options-addon");
  assert.deepEqual(save(rules([summer])).data.rules.conditions, [summer]);
  assert.match(save(rules([{ ...summer, value: "gid://shopify/Product/42" }])).errors.join(), /Condition 1: choose a collection/, "only collection IDs");

  // Status, category, sales channel and catalog, as in Shopify's product filters.
  const shirt = {
    tags: [],
    status: "DRAFT",
    category: { id: "gid://shopify/TaxonomyCategory/aa-1-13" },
    publications: ["gid://shopify/Publication/7"],
  };
  const online = { field: "channel", op: "is", value: "gid://shopify/Publication/7", label: "Online Store" };
  const europe = { field: "catalog", op: "is", value: "gid://shopify/Publication/9", label: "Europe", kind: "region" };
  const tops = { field: "category", op: "is", value: "gid://shopify/TaxonomyCategory/aa-1-13", label: "Tops" };
  assert.equal(appliesTo(rules([{ field: "status", op: "is", value: "DRAFT" }]), shirt), true);
  assert.equal(appliesTo(rules([tops, online]), shirt), true);
  assert.equal(appliesTo(rules([europe]), shirt), false);
  assert.equal(appliesTo(rules([{ ...europe, op: "not" }]), shirt), true);
  assert.equal(
    rulesQuery(rules([{ field: "status", op: "not", value: "ARCHIVED" }, tops, europe])),
    "(-status:archived AND category_id:aa-1-13 AND publication_ids:9) -tag:product-options-addon",
  );
  assert.deepEqual(save(rules([europe, { field: "status", op: "is", value: "NOPE" }])).data.rules.conditions, [
    europe,
    { field: "status", op: "is", value: "" },
  ]);
  assert.match(save(rules([{ ...tops, value: "rings" }])).errors.join(), /Condition 1: choose a category/, "only category IDs");
  assert.equal(save(rules([{ ...europe, kind: "moon" }])).data.rules.conditions[0].kind, "region");
  assert.deepEqual(save(undefined, ["gid://shopify/Product/1"]).data.rules.mode, "manual");
});

test("rules: product metafields, matched like Shopify's search", () => {
  const rules = (conditions, match = "all") => ({ mode: "match", match, conditions });
  const mf = (key, type, value, op = "is") => ({ field: "metafield", op, value, key, label: key, type });
  const tee = {
    tags: [],
    metafields: { "custom.material": "Cotton", "custom.sizes": ["S", "M"], "custom.organic": true, "custom.weight": "2.50", "custom.empty": null },
  };
  const material = mf("custom.material", "single_line_text_field", "Cotton");
  assert.equal(appliesTo(rules([material]), tee), true);
  assert.equal(appliesTo(rules([mf("custom.material", "single_line_text_field", "cotton")]), tee), false, "case-sensitive, as Shopify searches");
  assert.equal(appliesTo(rules([mf("custom.sizes", "list.single_line_text_field", "M")]), tee), true, "a list matches if any item does");
  assert.equal(appliesTo(rules([mf("custom.organic", "boolean", "true")]), tee), true);
  assert.equal(appliesTo(rules([mf("custom.organic", "boolean", "false")]), tee), false);
  assert.equal(appliesTo(rules([mf("custom.weight", "number_decimal", "2.5")]), tee), true, "numbers compare as numbers");
  assert.equal(appliesTo(rules([mf("custom.empty", "single_line_text_field", "x", "not")]), tee), true, "no value: 'is not' holds");
  assert.equal(appliesTo(rules([mf("custom.gone", "single_line_text_field", "x")]), tee), false);

  // Searched only where Shopify can filter it; otherwise a superset ("all") or every product ("any").
  const filterable = new Set(["custom.material"]);
  const tagIs = { field: "tag", op: "is", value: "tee" };
  assert.deepEqual(rulesSearch(rules([{ ...material, op: "not" }, mf("custom.organic", "boolean", "true")]), new Set(["custom.material", "custom.organic"])), {
    query: '(-metafields.custom.material:"Cotton" AND metafields.custom.organic:true) -tag:product-options-addon',
    exact: true,
  });
  assert.deepEqual(rulesSearch(rules([tagIs, mf("custom.organic", "boolean", "true")]), filterable), {
    query: '(tag:"tee") -tag:product-options-addon',
    exact: false,
  });
  assert.deepEqual(rulesSearch(rules([tagIs, mf("custom.organic", "boolean", "true")], "any"), filterable), {
    query: "-tag:product-options-addon",
    exact: false,
  });

  const save = (conditions) => validateOptionSet({ name: "Set", fields: [field()], rules: rules(conditions) });
  assert.deepEqual(save([material]).data.rules.conditions, [material]);
  assert.equal(save([mf("custom.weight", "number_integer", "07")]).data.rules.conditions[0].value, "7");
  assert.match(save([mf("custom.weight", "number_integer", "lots")]).errors.join(), /Condition 1: enter a number/);
  assert.match(save([mf("custom.organic", "boolean", "yes")]).errors.join(), /Condition 1: choose true or false/);
  assert.match(save([mf("app--123.options", "single_line_text_field", "x")]).errors.join(), /choose a metafield/, "never an app's own");
  assert.match(save([mf("custom.stars", "rating", "4")]).errors.join(), /choose a metafield/, "only types we can compare");

  // Category metafields (Color…) point at metaobject entries: matched by ID, shown by name.
  const red = { ...mf("shopify.color-pattern", "list.metaobject_reference", "gid://shopify/Metaobject/7"), valueLabel: "Red" };
  const shirt = { tags: [], metafields: { "shopify.color-pattern": ["gid://shopify/Metaobject/5", "gid://shopify/Metaobject/7"] } };
  assert.equal(appliesTo(rules([red]), shirt), true);
  assert.equal(appliesTo(rules([{ ...red, op: "not" }]), shirt), false);
  assert.deepEqual(save([red]).data.rules.conditions, [red]);
  assert.match(save([{ ...red, value: "Red" }]).errors.join(), /Condition 1: choose a value/, "only entry IDs");
  assert.equal(
    rulesQuery(rules([red]), new Set(["shopify.color-pattern"])),
    '(metafields.shopify.color-pattern:"gid://shopify/Metaobject/7") -tag:product-options-addon',
  );
});

test("cleanShopDomain sanitizes handles, URLs, and admin URLs", async () => {
  const { cleanShopDomain } = await import("./options.js");
  assert.equal(cleanShopDomain("testing-mongodb"), "testing-mongodb.myshopify.com");
  assert.equal(cleanShopDomain("testing-mongodb.myshopify.com"), "testing-mongodb.myshopify.com");
  assert.equal(cleanShopDomain("https://testing-mongodb.myshopify.com/"), "testing-mongodb.myshopify.com");
  assert.equal(cleanShopDomain("https://admin.shopify.com/store/testing-mongodb"), "testing-mongodb.myshopify.com");
  assert.equal(cleanShopDomain("https://admin.shopify.com/store/testing-mongodb/apps"), "testing-mongodb.myshopify.com");
  assert.equal(cleanShopDomain(""), "");
});

test("manual placement extension reuses shared renderer, stays under 10 KB, and is documented in Help", () => {
  const read = (rel) => readFileSync(new URL(rel, import.meta.url), "utf8");
  const block = read("../extensions/product-options/blocks/product_options.liquid");
  const embed = read("../extensions/product-options/blocks/product_options_embed.liquid");
  const snippet = read("../extensions/product-options/snippets/product_options_fields.liquid");
  const script = read("../extensions/product-options/assets/product-options.js");
  const help = read("./routes/app.help.jsx");

  // Both App Block and App Embed delegate to the same shared renderer snippet.
  assert.match(block, /render 'product_options_fields'/);
  assert.match(embed, /render 'product_options_fields'/);
  assert.ok(snippet.includes("data-po-root"));

  // App Block keeps its existing section target and schema unchanged.
  assert.match(block, /"target":\s*"section"/);
  assert.match(block, /"javascript":\s*"product-options\.js"/);

  // App Embed targets body for legacy + OS 2.0 themes and wraps fields in <template data-po-manual>.
  assert.match(embed, /"target":\s*"body"/);
  assert.match(embed, /"templates":\s*\["product"\]/);
  assert.match(embed, /<template data-po-manual>/);
  assert.match(embed, /product-options-upload\.js/);
  assert.match(embed, /product-options-links\.js/);

  // Keep product-options.js within Shopify's 10 KB schema script budget.
  const scriptBytes = new TextEncoder().encode(script).length;
  assert.ok(scriptBytes <= 10_000, `product-options.js is ${scriptBytes} bytes`);

  // Installation guide documents Manual installation with the exact copyable snippet.
  assert.ok(help.includes("Manual installation"));
  assert.ok(help.includes('<div id="countless-options"></div>'));
});

// Minimal DOM harness to run extensions/product-options/assets/product-options.js end-to-end in node:vm.
function createMockDom() {
  const toCamel = (k) => k.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
  const toKebab = (k) => k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

  class MockClassList {
    constructor(node) {
      this._node = node;
      this._set = new Set();
    }
    _syncFromAttr(val) {
      this._set = new Set(String(val || "").split(/\s+/).filter(Boolean));
    }
    add(...cls) {
      cls.forEach((c) => this._set.add(c));
    }
    remove(...cls) {
      cls.forEach((c) => this._set.delete(c));
    }
    toggle(c, force) {
      const on = force === undefined ? !this._set.has(c) : Boolean(force);
      on ? this._set.add(c) : this._set.delete(c);
      return on;
    }
    contains(c) {
      return this._set.has(c);
    }
  }

  class MockEvent {
    constructor(type, { bubbles = false } = {}) {
      this.type = type;
      this.bubbles = bubbles;
      this.defaultPrevented = false;
      this._stopped = false;
      this.target = null;
    }
    preventDefault() {
      this.defaultPrevented = true;
    }
    stopImmediatePropagation() {
      this._stopped = true;
    }
  }

  function matchSingle(node, sel) {
    sel = sel.trim();
    if (!sel || node.nodeType !== 1) return false;
    // Tag prefix
    const tagMatch = sel.match(/^[a-zA-Z0-9_-]+/);
    if (tagMatch) {
      if (node.tagName !== tagMatch[0].toUpperCase()) return false;
      sel = sel.slice(tagMatch[0].length);
    }
    while (sel.length) {
      if (sel[0] === ".") {
        const m = sel.match(/^\.([a-zA-Z0-9_-]+)/);
        if (!m || !node.classList.contains(m[1])) return false;
        sel = sel.slice(m[0].length);
      } else if (sel[0] === "#") {
        const m = sel.match(/^#([a-zA-Z0-9_-]+)/);
        if (!m || node.id !== m[1]) return false;
        sel = sel.slice(m[0].length);
      } else if (sel[0] === "[") {
        const m = sel.match(/^\[([a-zA-Z0-9_-]+)(?:(\*?=)(?:"([^"]*)"|([^\]]+)))?\]/);
        if (!m) return false;
        const [, attr, op, quoted, bare] = m;
        const expected = quoted ?? bare;
        const val = node.getAttribute(attr);
        if (!op) {
          if (val === null) return false;
        } else if (op === "=") {
          if (val !== expected) return false;
        } else if (op === "*=") {
          if (val === null || !val.includes(expected)) return false;
        }
        sel = sel.slice(m[0].length);
      } else if (sel.startsWith(":checked")) {
        if (!node.checked) return false;
        sel = sel.slice(":checked".length);
      } else {
        return false;
      }
    }
    return true;
  }

  function matches(node, selector) {
    return selector.split(",").some((part) => matchSingle(node, part));
  }

  class MockElement {
    constructor(tag, doc) {
      this.nodeType = 1;
      this.tagName = tag.toUpperCase();
      this.ownerDocument = doc;
      this.parentElement = null;
      this.children = [];
      this.attrs = new Map();
      this.classList = new MockClassList(this);
      this.listeners = [];
      this.hidden = false;
      this.disabled = false;
      this.required = false;
      this.checked = false;
      this.value = "";
      this.min = "";
      this.max = "";
      this.step = "";
      this.maxLength = -1;
      this.textContent = "";
      this._customValidity = "";
      this.validityReported = 0;
      this.dataset = new Proxy(
        {},
        {
          get: (_, prop) => {
            if (typeof prop !== "string") return undefined;
            const v = this.getAttribute(`data-${toKebab(prop)}`);
            return v === null ? undefined : v;
          },
          set: (_, prop, val) => {
            this.setAttribute(`data-${toKebab(prop)}`, String(val));
            return true;
          },
        },
      );
      if (this.tagName === "TEMPLATE") {
        this.content = new MockFragment(doc);
      }
    }
    get id() {
      return this.getAttribute("id") ?? "";
    }
    set id(v) {
      this.setAttribute("id", v);
    }
    get name() {
      return this.getAttribute("name") ?? "";
    }
    set name(v) {
      this.setAttribute("name", v);
    }
    get type() {
      return this.getAttribute("type") ?? (this.tagName === "INPUT" ? "text" : "");
    }
    set type(v) {
      this.setAttribute("type", v);
    }
    get className() {
      return [...this.classList._set].join(" ");
    }
    set className(v) {
      this.classList._syncFromAttr(v);
    }
    get isConnected() {
      let cur = this;
      while (cur.parentElement) cur = cur.parentElement;
      return cur === this.ownerDocument.documentElement;
    }
    get selectedOptions() {
      return this.children.filter((c) => c.tagName === "OPTION" && c.value === this.value);
    }
    setAttribute(name, value) {
      const s = String(value);
      this.attrs.set(name, s);
      if (name === "class") this.classList._syncFromAttr(s);
      if (name === "hidden") this.hidden = true;
      if (name === "required") this.required = true;
      if (name === "disabled") this.disabled = true;
      if (name === "checked") this.checked = true;
      if (name === "value") this.value = s;
      if (name === "min") this.min = s;
      if (name === "max") this.max = s;
      if (name === "step") this.step = s;
      if (name === "maxlength") this.maxLength = Number(s);
    }
    getAttribute(name) {
      if (name === "hidden") return this.hidden ? "" : null;
      return this.attrs.has(name) ? this.attrs.get(name) : null;
    }
    removeAttribute(name) {
      this.attrs.delete(name);
      if (name === "hidden") this.hidden = false;
      if (name === "required") this.required = false;
      if (name === "disabled") this.disabled = false;
    }
    toggleAttribute(name, force) {
      const on = force === undefined ? !this.attrs.has(name) : Boolean(force);
      on ? this.setAttribute(name, "") : this.removeAttribute(name);
      return on;
    }
    append(...nodes) {
      for (const n of nodes) {
        if (n instanceof MockFragment) {
          this.append(...n.children);
          n.children = [];
        } else {
          if (n.parentElement) n.remove();
          n.parentElement = this;
          this.children.push(n);
        }
      }
    }
    replaceChildren(...nodes) {
      for (const c of this.children) c.parentElement = null;
      this.children = [];
      this.append(...nodes);
    }
    remove() {
      if (!this.parentElement) return;
      this.parentElement.children = this.parentElement.children.filter((c) => c !== this);
      this.parentElement = null;
    }
    contains(other) {
      for (let cur = other; cur; cur = cur.parentElement) {
        if (cur === this) return true;
      }
      return false;
    }
    matches(sel) {
      return matches(this, sel);
    }
    closest(sel) {
      for (let cur = this; cur; cur = cur.parentElement) {
        if (cur.matches(sel)) return cur;
      }
      return null;
    }
    querySelectorAll(sel) {
      const out = [];
      const walk = (node) => {
        for (const c of node.children) {
          if (c.matches(sel)) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] ?? null;
    }
    setCustomValidity(msg) {
      this._customValidity = String(msg ?? "");
    }
    checkValidity() {
      if (this.disabled) return true;
      if (this._customValidity) return false;
      if (this.required) {
        if (this.type === "radio") {
          const scope = this.closest("[data-po-field]") ?? this.ownerDocument.body;
          return scope.querySelectorAll(`input[type="radio"]`).some((r) => r.name === this.name && r.checked);
        }
        if (this.type === "checkbox") return this.checked;
        return this.value !== "";
      }
      return true;
    }
    reportValidity() {
      const ok = this.checkValidity();
      if (!ok) this.validityReported += 1;
      return ok;
    }
    addEventListener(type, fn, capture = false) {
      this.listeners.push({ type, fn, capture: Boolean(capture) });
    }
    dispatchEvent(event) {
      event.target = this;
      const path = [];
      for (let cur = this; cur; cur = cur.parentElement) path.push(cur);
      path.push(this.ownerDocument);
      for (const node of [...path].reverse()) {
        for (const l of node.listeners) {
          if (l.type === event.type && l.capture) {
            l.fn(event);
            if (event._stopped) return !event.defaultPrevented;
          }
        }
      }
      for (const node of event.bubbles ? path : [this]) {
        for (const l of node.listeners) {
          if (l.type === event.type && !l.capture) {
            l.fn(event);
            if (event._stopped) return !event.defaultPrevented;
          }
        }
      }
      return !event.defaultPrevented;
    }
    cloneNode(deep) {
      const copy = new MockElement(this.tagName, this.ownerDocument);
      for (const [k, v] of this.attrs) copy.setAttribute(k, v);
      copy.hidden = this.hidden;
      copy.disabled = this.disabled;
      copy.required = this.required;
      copy.checked = this.checked;
      copy.value = this.value;
      copy.textContent = this.textContent;
      if (deep) {
        for (const c of this.children) copy.append(c.cloneNode(true));
      }
      return copy;
    }
  }

  class MockFragment {
    constructor(doc) {
      this.ownerDocument = doc;
      this.children = [];
    }
    append(...nodes) {
      for (const n of nodes) {
        n.parentElement = null;
        this.children.push(n);
      }
    }
    cloneNode(deep) {
      const frag = new MockFragment(this.ownerDocument);
      if (deep) for (const c of this.children) frag.append(c.cloneNode(true));
      return frag;
    }
  }

  const doc = {
    listeners: [],
    documentElement: null,
    body: null,
    createElement(tag) {
      return new MockElement(tag, doc);
    },
    getElementById(id) {
      return doc.documentElement.querySelector(`#${id}`);
    },
    querySelector(sel) {
      return doc.documentElement.querySelector(sel);
    },
    querySelectorAll(sel) {
      return doc.documentElement.querySelectorAll(sel);
    },
    addEventListener(type, fn, capture = false) {
      doc.listeners.push({ type, fn, capture: Boolean(capture) });
    },
  };
  doc.documentElement = new MockElement("html", doc);
  doc.documentElement.lang = "en-US";
  doc.body = new MockElement("body", doc);
  doc.documentElement.append(doc.body);

  const observers = [];
  class MockMutationObserver {
    constructor(cb) {
      this.cb = cb;
      observers.push(this);
    }
    observe() {}
  }

  const make = (tag, attrs = {}, children = []) => {
    const node = doc.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === "textContent") node.textContent = v;
      else if (k === "dataset") for (const [dk, dv] of Object.entries(v)) node.dataset[toCamel(dk)] = dv;
      else if (v === true) node.setAttribute(k, "");
      else if (v !== false && v != null) node.setAttribute(k, v);
    }
    for (const c of children) node.append(c);
    return node;
  };

  return { doc, make, MockEvent, MockMutationObserver, triggerMutations: () => observers.forEach((o) => o.cb([])) };
}

function buildOptionsRoot(make, { id, source }) {
  const swatchRed = make("input", { class: "po__sr", type: "radio", id: `${id}-1-1`, name: `${id}-1`, value: "Red", required: true });
  const swatchGold = make("input", { class: "po__sr", type: "radio", id: `${id}-1-2`, name: `${id}-1`, value: "Gold", "data-po-price": "15", required: true });
  const swatchField = make("div", { class: "po__field", "data-po-field": true, "data-po-id": "color", "data-po-label": "Color" }, [
    make("span", { class: "po__picked", "data-po-picked": true }),
    swatchRed,
    swatchGold,
  ]);
  const noteInput = make("input", { class: "po__input", type: "text", id: `${id}-2`, required: true });
  const followUp = make(
    "div",
    {
      class: "po__field",
      "data-po-field": true,
      "data-po-id": "engraving",
      "data-po-label": "Engraving",
      "data-po-price": "10",
      "data-po-when": "color",
      "data-po-values": JSON.stringify(["Gold"]),
      hidden: true,
    },
    [noteInput],
  );
  const uploadHidden = make("input", { class: "po__input", type: "hidden" });
  const uploadField = make(
    "div",
    { class: "po__field", "data-po-field": true, "data-po-id": "artwork", "data-po-label": "Artwork", "data-po-price": "5" },
    [make("input", { class: "po__file", type: "file" }), uploadHidden],
  );
  const summary = make("div", { class: "po__summary", "data-po-summary": true, hidden: true }, [
    make("div", { "data-po-summary-lines": true }),
    make("span", { "data-po-options-total": true }),
    make("p", { "data-po-grand": true, hidden: true }, [make("span", { "data-po-grand-total": true })]),
  ]);

  return make(
    "div",
    {
      class: "po",
      id,
      "data-po-root": true,
      "data-po-source": source,
      "data-po-currency": "USD",
      "data-po-variant-ids": JSON.stringify([101]),
      "data-po-variant-prices": JSON.stringify([5000]),
      "data-po-pick-one": "Select at least one option.",
      "data-po-each-label": "each",
      "data-po-per-label": "per",
    },
    [swatchField, followUp, uploadField, summary],
  );
}

async function runStorefrontScript({ doc, MockEvent, MockMutationObserver }) {
  const vm = await import("node:vm");
  const code = readFileSync(new URL("../extensions/product-options/assets/product-options.js", import.meta.url), "utf8");
  const win = { Shopify: { currency: { active: "USD", rate: 1 } } };
  const ctx = vm.createContext({
    window: win,
    document: doc,
    Event: MockEvent,
    MutationObserver: MockMutationObserver,
    Intl,
    JSON,
    Map,
    Set,
    Number,
    String,
    Math,
    Object,
    Array,
    Boolean,
  });
  vm.runInContext(code, ctx);
  return win;
}

test("manual placement renders inside product form, supports swatches, conditions, validation, uploads, pricing, and re-renders", async () => {
  const dom = createMockDom();
  const { doc, make, MockEvent, triggerMutations } = dom;

  // Another earlier form on the page (e.g., quick-add) to prove manual placement binds to its enclosing form.
  const otherForm = make("form", { action: "/cart/add" }, [make("button", { type: "submit", name: "add" })]);
  const placeholder = make("div", { id: "countless-options" });
  const addBtn = make("button", { type: "submit", name: "add" });
  const productForm = make("form", { action: "/cart/add" }, [
    make("input", { type: "hidden", name: "id", value: "101" }),
    placeholder,
    addBtn,
  ]);
  const tpl = make("template", { "data-po-manual": true });
  tpl.content.append(buildOptionsRoot(make, { id: "po-manual-1", source: "manual" }));
  doc.body.append(otherForm, productForm, tpl);

  await runStorefrontScript(dom);

  // Mounted inside #countless-options, bound to enclosing productForm (not otherForm).
  const root = placeholder.querySelector("[data-po-root]");
  assert.ok(root, "options should mount into #countless-options");
  assert.equal(root.dataset.poSource, "manual");
  assert.equal(productForm.getAttribute("data-po-blocked"), "");
  assert.equal(otherForm.getAttribute("data-po-blocked"), null);

  // Clicking Add to Cart while required swatch is unselected blocks submission and highlights errors.
  const blockedClick = new MockEvent("click", { bubbles: true });
  addBtn.dispatchEvent(blockedClick);
  assert.equal(blockedClick.defaultPrevented, true);
  assert.equal(root.classList.contains("po--checked"), true);

  // Selecting Gold swatch updates swatch label, reveals conditional Engraving field, and keeps form blocked until Engraving is filled.
  const gold = root.querySelector("#po-manual-1-1-2");
  gold.checked = true;
  gold.dispatchEvent(new MockEvent("change", { bubbles: true }));
  assert.equal(root.querySelector("[data-po-picked]").textContent, ": Gold");
  const engravingField = root.querySelector('[data-po-id="engraving"]');
  assert.equal(engravingField.hidden, false);
  assert.equal(productForm.getAttribute("data-po-blocked"), "");

  // Filling Engraving + simulating file upload clears block and mirrors all properties + _options into productForm.
  const engravingInput = engravingField.querySelector(".po__input");
  engravingInput.value = "Happy Birthday";
  engravingInput.dispatchEvent(new MockEvent("input", { bubbles: true }));

  const uploadField = root.querySelector('[data-po-id="artwork"]');
  const fileUrl = "https://cdn.shopify.com/s/files/1/0/files/art.png";
  uploadField.dataset.poShow = "View image file";
  const uploadHidden = uploadField.querySelector(".po__input");
  uploadHidden.value = fileUrl;
  uploadHidden.dispatchEvent(new MockEvent("input", { bubbles: true }));

  assert.equal(productForm.getAttribute("data-po-blocked"), null);
  assert.equal(root.querySelector("[data-po-options-total]").textContent, "+$30.00");
  assert.equal(root.querySelector("[data-po-grand-total]").textContent, "$80.00");

  const mirrorBox = productForm.querySelector('[data-po-mirror="po-manual-1"]');
  assert.ok(mirrorBox, "mirror box should be appended to enclosing product form");
  const mirrors = Object.fromEntries(mirrorBox.querySelectorAll("input").map((i) => [i.name, i.value]));
  assert.equal(mirrors["properties[Color]"], "Gold (+$15.00)");
  assert.equal(mirrors["properties[Engraving]"], "Happy Birthday (+$10.00)");
  assert.equal(mirrors["properties[Artwork]"], "View image file (+$5.00)");
  assert.equal(mirrors["properties[_Artwork]"], fileUrl);
  assert.deepEqual(JSON.parse(mirrors["properties[_options]"]), {
    color: ["Gold"],
    engraving: "Happy Birthday",
    artwork: fileUrl,
  });

  // Clicking Add to Cart once valid is allowed.
  const validClick = new MockEvent("click", { bubbles: true });
  addBtn.dispatchEvent(validClick);
  assert.equal(validClick.defaultPrevented, false);

  // Theme section re-render replacing #countless-options with an empty div re-mounts automatically.
  placeholder.replaceChildren();
  triggerMutations();
  assert.ok(placeholder.querySelector("[data-po-root]"), "should re-mount after section re-render");
});

test("manual placement takes priority over app block and prevents duplicate rendering", async () => {
  const dom = createMockDom();
  const { doc, make } = dom;

  const placeholder = make("div", { id: "countless-options" });
  const form = make("form", { action: "/cart/add" }, [
    make("input", { type: "hidden", name: "id", value: "101" }),
    placeholder,
    make("button", { type: "submit", name: "add" }),
  ]);
  const appBlock = buildOptionsRoot(make, { id: "po-block-9", source: "block" });
  const tpl = make("template", { "data-po-manual": true });
  tpl.content.append(buildOptionsRoot(make, { id: "po-manual-2", source: "manual" }));
  doc.body.append(form, appBlock, tpl);

  await runStorefrontScript(dom);

  const roots = doc.querySelectorAll("[data-po-root]");
  assert.equal(roots.length, 1, "only one product options root should exist");
  assert.equal(roots[0].dataset.poSource, "manual");
  assert.equal(placeholder.contains(roots[0]), true);
  assert.equal(appBlock.isConnected, false, "app block must be removed when manual placement is present");
});

test("existing app block stays unchanged when manual snippet is absent (even if embed is enabled)", async () => {
  const dom = createMockDom();
  const { doc, make } = dom;

  const form = make("form", { action: "/cart/add" }, [
    make("input", { type: "hidden", name: "id", value: "101" }),
    make("button", { type: "submit", name: "add" }),
  ]);
  const appBlock = buildOptionsRoot(make, { id: "po-block-7", source: "block" });
  const section = make("div", { class: "shopify-section" }, [form, appBlock]);
  const tpl = make("template", { "data-po-manual": true });
  tpl.content.append(buildOptionsRoot(make, { id: "po-manual-7", source: "manual" }));
  doc.body.append(section, tpl);

  await runStorefrontScript(dom);

  const roots = doc.querySelectorAll("[data-po-root]");
  assert.equal(roots.length, 1);
  assert.equal(roots[0], appBlock);
  assert.equal(appBlock.dataset.poReady, "true");
  assert.equal(form.getAttribute("data-po-blocked"), "");
});

test("app embed renders nothing when neither #countless-options nor app block is present", async () => {
  const dom = createMockDom();
  const { doc, make } = dom;

  const form = make("form", { action: "/cart/add" }, [make("button", { type: "submit", name: "add" })]);
  const tpl = make("template", { "data-po-manual": true });
  tpl.content.append(buildOptionsRoot(make, { id: "po-manual-8", source: "manual" }));
  doc.body.append(form, tpl);

  await runStorefrontScript(dom);

  assert.equal(doc.querySelectorAll("[data-po-root]").length, 0);
  assert.equal(form.getAttribute("data-po-blocked"), null);
});

test("app block relocates into #countless-options without duplication when app embed is off", async () => {
  const dom = createMockDom();
  const { doc, make } = dom;

  const placeholder = make("div", { id: "countless-options" });
  const form = make("form", { action: "/cart/add" }, [
    make("input", { type: "hidden", name: "id", value: "101" }),
    placeholder,
    make("button", { type: "submit", name: "add" }),
  ]);
  const appBlock = buildOptionsRoot(make, { id: "po-block-10", source: "block" });
  doc.body.append(form, appBlock);

  await runStorefrontScript(dom);

  const roots = doc.querySelectorAll("[data-po-root]");
  assert.equal(roots.length, 1);
  assert.equal(placeholder.contains(appBlock), true);
  assert.equal(appBlock.dataset.poReady, "true");
  assert.equal(form.getAttribute("data-po-blocked"), "");
});

test("shopify.app.toml declares valid [network_access] allowed_sources matching storefront origins", () => {
  const toml = readFileSync(new URL("../shopify.app.toml", import.meta.url), "utf8");
  const section = toml.match(/\[network_access\][\s\S]*?(?=\n\[|$)/)?.[0];
  assert.ok(section, "shopify.app.toml must declare a [network_access] section");

  const listMatch = section.match(/allowed_sources\s*=\s*\[([\s\S]*?)\]/);
  assert.ok(listMatch, "[network_access] must define allowed_sources");

  const sources = [...listMatch[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(sources, ["https://shopify-staged-uploads.storage.googleapis.com"]);

  for (const src of sources) {
    assert.equal(src, src.toLowerCase(), `origin must be lowercase: ${src}`);
    assert.match(src, /^https:\/\/[a-z0-9.-]+$/, `origin must be an HTTPS origin with no path, port, or trailing slash: ${src}`);
    assert.ok(!src.includes("*"), `avoid broad wildcards: ${src}`);
  }

  // Ensure storefront extension files do not reference undeclared third-party origins.
  const extDir = new URL("../extensions/product-options/", import.meta.url);
  for (const file of readdirSync(extDir, { recursive: true }).filter((f) => /\.(js|css|liquid)$/.test(f))) {
    const content = readFileSync(new URL(file.replaceAll("\\", "/"), extDir), "utf8");
    const urls = [...content.matchAll(/https?:\/\/[^\s"'`)\\]+/g)].map((m) => m[0]);
    for (const url of urls) {
      assert.match(url, /^https:\/\/cdn\.shopify\.com\//, `unexpected external URL in ${file}: ${url}`);
    }
  }
});
