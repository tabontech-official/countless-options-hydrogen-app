(() => {
  if (window.poOptions) return;
  window.poOptions = true;
  const doc = document;
  const FORM = 'form[action*="/cart/add"]';
  const BUY = '[type="submit"], [name="add"], .shopify-payment-button, shopify-accelerated-checkout';
  const NO_INST = '.installment, [id*="installment"]';
  const INP = "input, select, textarea";
  const ROOT = "[data-po-root]";
  const MOUNTED = `${ROOT}, [data-po-empty]`;
  const BLK = '[data-po-source="block"]';
  const cents = (n) => Math.round((Number(n) || 0) * 100);
  const el = (tag, props) => Object.assign(doc.createElement(tag), props);
  const q = (p, s) => p?.querySelector(s);
  const qa = (p, s) => [...(p?.querySelectorAll(s) ?? [])];
  const on = (t, ev, fn, cap) => t.addEventListener(ev, fn, cap);

  // Add-to-cart form: enclosing form first (manual placement), else section, else document.
  function findForm(root) {
    const own = root.closest(FORM);
    if (own && !own.matches(NO_INST)) return own;
    for (const scope of [root.closest(".shopify-section"), doc]) {
      const forms = qa(scope, FORM).filter((f) => !f.matches(NO_INST));
      const form = forms.find((f) => q(f, '[type="submit"], [name="add"]')) ?? forms[0];
      if (form) return form;
    }
    return null;
  }

  // Answers + unmultiplied price (shop cents). Numbers match pricing.js.
  function read(field) {
    const input = q(field, ".po__input");
    const fee = cents(field.dataset.poPrice);
    if (input?.type === "number") {
      let n = input.value === "" ? NaN : Number(input.value);
      if (!Number.isFinite(n)) return { values: [] };
      if (input.step === "1") n = Math.round(n);
      if (input.min !== "") n = Math.max(n, Number(input.min));
      if (input.max !== "") n = Math.min(n, Number(input.max));
      return { values: [String(n)], base: fee, n };
    }
    if (input?.tagName === "SELECT") {
      const opt = input.selectedOptions[0];
      return opt?.value ? { values: [opt.value], base: cents(opt.dataset.poPrice) } : { values: [] };
    }
    if (input) {
      const text = input.value.trim();
      return text ? { values: [text], base: fee } : { values: [] };
    }
    const checked = qa(field, "input:checked");
    return { values: checked.map((c) => c.value), base: checked.reduce((s, c) => s + (c.dataset.poPrice ? cents(c.dataset.poPrice) : fee), 0) };
  }

  function init(root) {
    const rd = root.dataset;
    if (rd.poReady) return;
    rd.poReady = "true";
    const fields = qa(root, "[data-po-field]");
    const byId = (id) => q(root, `[data-po-id="${id}"]`);
    const controls = qa(root, INP);
    const shownFor = new Map(fields.map((f) => [f, f.dataset.poWhen && JSON.parse(f.dataset.poValues)]));
    const summary = q(root, "[data-po-summary]");
    const $ = (s) => q(summary, s);
    const variantIds = JSON.parse(rd.poVariantIds);
    const variantPrices = JSON.parse(rd.poVariantPrices);

    const { active = rd.poCurrency, rate = 1 } = window.Shopify?.currency ?? {};
    const fmt = new Intl.NumberFormat(doc.documentElement.lang || undefined, { style: "currency", currency: active });
    const money = (c) => fmt.format((c / 100) * Number(rate));
    const suffix = (f) => {
      const per = f.dataset.poPer;
      const unit = per && byId(per)?.dataset.poUnit;
      return per ? ` ${unit ? `${rd.poPerLabel} ${unit}` : rd.poEachLabel}` : "";
    };
    for (const tag of qa(root, "[data-po-amount]")) {
      tag.textContent = ` +${money(cents(tag.dataset.poAmount))}${suffix(tag.closest("[data-po-field]"))}`;
    }
    for (const opt of qa(root, "option[data-po-price]")) {
      opt.textContent += ` (+${money(cents(opt.dataset.poPrice))}${suffix(opt.closest("[data-po-field]"))})`;
    }

    let picked = [];

    const evaluate = () => {
      const answers = new Map();
      const numbers = new Map();
      const shown = new Set();
      picked = [];
      for (const f of fields) {
        const d = f.dataset;
        const match = shownFor.get(f);
        const vis = !match || (answers.get(d.poWhen) ?? []).some((v) => match.includes(v));
        f.hidden = !vis;
        for (const c of qa(f, INP)) c.disabled = !vis;
        if (!vis) continue;
        shown.add(d.poId);
        const ans = read(f);
        if (!ans.values.length) continue;
        answers.set(d.poId, ans.values);
        if (ans.n !== undefined) numbers.set(d.poId, ans.n);
        picked.push({ field: f, ...ans });
      }
      for (const p of picked) {
        const per = p.field.dataset.poPer;
        const fallback = shown.has(per) ? Number(q(byId(per), ".po__input").min) || 0 : 0;
        p.units = per ? Math.max(numbers.get(per) ?? fallback, 0) : 1;
        p.price = Math.round(p.base * p.units);
      }
    };

    const mirror = () => {
      const form = findForm(root);
      if (!form) return;
      form.toggleAttribute("data-po-blocked", root.classList.contains("po--blocked"));
      let box = q(form, `[data-po-mirror="${root.id}"]`);
      if (!box) {
        box = el("div", { hidden: true });
        box.dataset.poMirror = root.id;
        form.append(box);
      }
      const hid = (name, value) => el("input", { type: "hidden", name, value });
      const opts = Object.fromEntries(
        picked.map(({ field: f, values }) => [f.dataset.poId, q(f, "select, [type=radio], [data-po-multi]") ? values : values[0]]),
      );
      box.replaceChildren(
        ...picked.flatMap(({ field: { dataset: d }, values: v, price }) => [
          hid(`properties[${d.poLabel}]`, (d.poShow ?? v.join(", ")) + (price ? ` (+${money(price)})` : "")),
          ...(d.poShow ? [hid(`properties[_${d.poLabel}]`, v[0])] : []),
        ]),
        ...(picked.length ? [hid("properties[_options]", JSON.stringify(opts))] : []),
      );
    };

    const render = () => {
      const total = picked.reduce((s, p) => s + p.price, 0);
      summary.hidden = !total;
      if (!total) return;
      $("[data-po-summary-lines]").replaceChildren(
        ...picked
          .filter((p) => p.price)
          .map(({ field: { dataset: d }, values, base, units, price }) => {
            const cnt = `${units} × ${money(base)}`;
            const ans = !d.poPer ? values.join(", ") : d.poPer === d.poId ? cnt : `${values.join(", ")}, ${cnt}`;
            const row = el("p", { className: "po__summary-row" });
            row.append(el("span", { textContent: `${d.poLabel}: ${ans}` }), el("span", { textContent: `+${money(price)}` }));
            return row;
          }),
      );
      $("[data-po-options-total]").textContent = `+${money(total)}`;
      const base = variantPrices[variantIds.indexOf(Number(q(findForm(root), '[name="id"]')?.value))];
      $("[data-po-grand]").hidden = base == null;
      if (base != null) $("[data-po-grand-total]").textContent = fmt.format(base / 100 + (total / 100) * Number(rate));
    };

    const update = () => {
      evaluate();
      for (const f of fields) {
        const cnt = q(f, "[data-po-count]");
        const inp = q(f, ".po__input");
        if (cnt) cnt.textContent = `${inp.value.length}/${inp.maxLength}`;
        const val = picked.find((p) => p.field === f)?.values.join(", ") ?? "";
        const shown = q(f, "[data-po-picked]");
        if (shown) shown.textContent = val && `: ${val}`;
        q(f, "[data-po-required]")?.setCustomValidity(val ? "" : rd.poPickOne);
      }
      root.classList.toggle("po--blocked", controls.some((c) => !c.checkValidity()));
      render();
      mirror();
    };
    on(root, "input", update);
    on(root, "change", update);
    on(root, "invalid", () => root.classList.add("po--checked"), true);
    on(root, "click", (e) => {
      const btn = e.target.closest("[data-po-step]");
      if (!btn) return;
      const inp = q(btn.parentElement, ".po__input");
      btn.dataset.poStep === "1" ? inp.stepUp() : inp.stepDown();
      inp.dispatchEvent(new Event("input", { bubbles: true }));
    });
    on(doc, "change", (e) => {
      if (root.isConnected && !root.contains(e.target)) render();
    });
    update();

    const guard = (e) => {
      const form = root.isConnected && findForm(root);
      if (!form) return;
      if (e.type === "submit" ? e.target !== form : !form.contains(e.target.closest?.(BUY))) return;
      const bad = controls.find((c) => !c.checkValidity());
      if (!bad) return mirror();
      e.preventDefault();
      e.stopImmediatePropagation();
      root.classList.add("po--checked");
      bad.reportValidity();
    };
    on(doc, "submit", guard, true);
    on(doc, "click", guard, true);
  }

  const clearMirrors = (b) => {
    for (const m of b.id ? qa(doc, `[data-po-mirror="${b.id}"]`) : []) {
      m.closest("form")?.removeAttribute("data-po-blocked");
      m.remove();
    }
  };

  // Mount into #countless-options with priority over any app block.
  function mount() {
    const target = doc.getElementById("countless-options");
    if (!target) return;
    const tpl = q(doc, "template[data-po-manual]");
    const mounted = q(target, MOUNTED);
    const out = (sel) => qa(doc, sel).filter((n) => !target.contains(n));
    const blocks = out(`${ROOT}${BLK}`);
    const empties = out(`.po--empty${BLK}`);

    if (tpl) {
      if (!mounted) target.replaceChildren(tpl.content.cloneNode(true));
    } else if (!mounted && blocks.length) {
      const first = blocks.shift();
      target.replaceChildren(first);
      if (first.dataset.poReady) {
        clearMirrors(first);
        first.dispatchEvent(new Event("change"));
      }
    } else if (!mounted && empties.length) {
      target.replaceChildren(empties.shift());
    }
    if (tpl || mounted || q(target, MOUNTED)) {
      for (const b of blocks) clearMirrors(b), b.remove();
      for (const e of empties) e.remove();
    }
  }

  const boot = () => {
    mount();
    qa(doc, ROOT).forEach(init);
  };
  boot();
  if (doc.body) new MutationObserver(boot).observe(doc.body, { childList: true, subtree: true });
})();
