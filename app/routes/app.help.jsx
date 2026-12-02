import { useEffect, useRef, useState } from "react";
import { Link, useLoaderData } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import { FIELD_TYPES, FREE_PRODUCT_LIMIT, MAX_UPLOAD_BYTES } from "../options";
import { manualEmbedUrl, themeEditorUrl } from "../options.server";

export const loader = async ({ request }) => {
  const { session } = await authenticate.admin(request);
  return {
    themeEditorUrl: themeEditorUrl(session.shop),
    manualEmbedUrl: manualEmbedUrl(session.shop),
    // Optional: set SUPPORT_EMAIL in .env to show the contact section.
    // eslint-disable-next-line no-undef
    supportEmail: process.env.SUPPORT_EMAIL || null,
  };
};

const MB = MAX_UPLOAD_BYTES / 1024 / 1024;
const typeNames = Object.values(FIELD_TYPES).map((t) => t.label);
const MANUAL_SNIPPET = '<div id="countless-options"></div>';

// Short, always-visible guides, one section per group. Each describes what the app does
// today, so keep them in step with the code. `steps` are numbered, `list` is bulleted,
// `snippet` is a copyable code block, `tip` is a tinted line, `action` a link
// (`theme` opens the product app block editor, `embed` opens App embeds).
const GUIDES = [
  {
    title: "Getting started",
    intro: "Set up an option set and get it onto your store.",
    articles: [
      {
        title: "Create an option set",
        steps: [
          "Go to Option sets and click Create option set, or start from a template.",
          "Add your questions and choose the products they appear on.",
          "Click Save.",
        ],
        action: { label: "Create option set", to: "/app/option-sets/new" },
      },
      {
        title: "Show options on your store",
        text: "Add the Product options block to your product page once. Every option set uses it.",
        steps: ["Click Open theme editor. The block is added to your product page.", "Move it above Add to cart and click Save."],
        tip: "Using a legacy theme, or a theme whose product form is inside a single block? Use Manual installation below instead.",
        action: { label: "Open theme editor", theme: true },
      },
      {
        title: "Choose products",
        list: [
          "Specific products: choose them in Shopify’s product picker.",
          "By conditions: tag, vendor, type, status, category, collection, sales channel or catalog, for example Tag is engraving.",
          "All products: every product, including ones you add later.",
        ],
        tip: "Conditions keep working on their own. Tag a product later and it gets the questions automatically, and the tag doesn’t have to exist yet.",
      },
      {
        title: "Hide a set",
        text: "Change its status to Draft and save. Switch back to Active to show it again.",
      },
      {
        title: "Plans",
        text: "Change plan anytime from Plans in the menu.",
        list: [`Free: options on up to ${FREE_PRODUCT_LIMIT} products.`, "Unlimited: options on every product."],
        tip: "On Free, a save that would go past the limit asks you to upgrade, and products added later past it don’t get options. Upgrade and every product your option sets cover gets them. Moving back to Free never removes options.",
        action: { label: "See plans", to: "/app/plans" },
      },
    ],
  },
  {
    title: "Manual installation",
    intro: "For legacy themes or custom product forms where the app block can't sit above Add to cart.",
    articles: [
      {
        title: "Place options manually with an HTML snippet",
        text: "Works on both legacy (vintage) themes and Online Store 2.0 themes. Enable the Product options (Manual) app embed, then add this HTML snippet anywhere on your product page — including inside your product form right above the Add to cart button.",
        snippet: MANUAL_SNIPPET,
        steps: [
          "Click Open App embeds below, turn on Product options (Manual), and click Save.",
          "In Shopify admin, go to Online Store → Themes → ⋯ → Edit code.",
          "Open the Liquid file containing your product form (commonly sections/main-product.liquid, snippets/buy-buttons.liquid, or sections/product-template.liquid).",
          "Paste the snippet above right before your Add to cart button inside the product form, then click Save.",
        ],
        tip: "If both the manual snippet and the Product options app block are present on the same product page, manual placement automatically takes priority so options are never rendered twice.",
        action: { label: "Open App embeds", embed: true },
      },
    ],
  },
  {
    title: "Questions and pricing",
    intro: "Ask customers what you need and charge for extras.",
    articles: [
      {
        title: "Answer types",
        text: `${typeNames.slice(0, -1).join(", ")} and ${typeNames.at(-1)}. Any of them can be required or priced.`,
      },
      {
        title: "Charge extra",
        text: "Turn on Charge extra on a question. Price each paid choice, or set one price that's charged when the question is filled in, ticked or uploaded.",
      },
      {
        title: "Charge per letter or unit",
        text: "Add a Number question, such as Number of letters, with a lowest and highest value. Then set the priced question's Charge to that number.",
      },
      {
        title: "Follow-up questions",
        text: "Choose ⋮ → Add follow-up question, or turn on Depends on another answer. A follow-up only appears after a matching answer, and is never required or charged while hidden.",
      },
      {
        title: "Required questions",
        text: "Tick Required. Customers can't add to cart until it's answered.",
      },
      {
        title: "File uploads",
        text: `Customers can upload images, PDFs and Word, Excel, PowerPoint or text files up to ${MB} MB. Files are saved in Content → Files and linked on the order. Cart and checkout show "View image file" (or "View uploaded file" for documents) instead of the long link.`,
        tip: "To make it a link in the cart, turn on Upload links in Online Store → Themes → Customize → App embeds.",
      },
    ],
  },
  {
    title: "Orders and checkout",
    intro: "What you see after a customer buys.",
    articles: [
      {
        title: "Customers' answers",
        text: "Open the order in Shopify admin. Answers are listed under the product, and uploaded files are links. The copies starting with _ are for you; customers don't see them.",
      },
      {
        title: "Option charges",
        text: "Paid options are added at checkout, priced from your settings. A hidden product called Option add-ons carries the charge.",
        tip: "Don't delete Option add-ons. If it's ever removed, edit and save any active option set with prices to restore it.",
      },
    ],
  },
  {
    title: "Troubleshooting",
    intro: "Quick fixes for common problems.",
    articles: [
      {
        title: "Options don't show on a product",
        list: [
          "The option set is Active.",
          "The product is picked in the set, or matches its conditions.",
          "Either the Product options block is on your product template, or Product options (Manual) is turned on in App embeds with the <div id=\"countless-options\"></div> snippet in your product template, and the theme is saved.",
          "Reinstalled the app? Remove the block (or toggle the app embed off and back on) and save again.",
        ],
        action: { label: "Open theme editor", theme: true },
      },
      {
        title: "Add to cart doesn't work",
        text: "A required question (*) isn't answered yet, or a file is still uploading.",
      },
      {
        title: "Store speed",
        text: "Options load with the product page itself. The block’s script is under 10 KB, plus about 8.5 KB on products with a file upload.",
      },
      {
        title: "Uninstalling",
        text: "Go to Settings → Apps, open Countless Options and click Uninstall. Options stop showing right away. Uninstalling deletes your option sets. Files customers uploaded stay in your store.",
      },
    ],
  },
];

export default function Help() {
  const { themeEditorUrl, manualEmbedUrl, supportEmail } = useLoaderData();

  return (
    <s-page heading="Help" inlineSize="large">
      <div className="co-wrap co-animate">
        {GUIDES.map((group) => (
          <section key={group.title} className="co-annotated">
            <div className="co-annotated__label">
              <h2>{group.title}</h2>
              <p>{group.intro}</p>
            </div>
            <div className="co-glass co-guides">
              {group.articles.map((a) => (
                <Article
                  key={a.title}
                  article={a}
                  themeEditorUrl={themeEditorUrl}
                  manualEmbedUrl={manualEmbedUrl}
                />
              ))}
            </div>
          </section>
        ))}

        {supportEmail && (
          <section className="co-annotated">
            <div className="co-annotated__label">
              <h2>Need help?</h2>
              <p>Can’t find the answer? Email us and we’ll help.</p>
            </div>
            <div className="co-glass co-card co-contact">
              <span className="co-tile" aria-hidden="true">
                <s-icon type="email" />
              </span>
              <p>Include your store address, the product you’re working on and a screenshot if you can.</p>
              {/* _blank: the admin's frame blocks navigating itself to mailto: ("This content is blocked"). */}
              <a
                className="co-btn co-btn--dark"
                href={`mailto:${supportEmail}?subject=${encodeURIComponent("Countless Options help")}`}
                target="_blank"
                rel="noreferrer"
              >
                Send an email
              </a>
              <small>{supportEmail}</small>
            </div>
          </section>
        )}
      </div>
    </s-page>
  );
}

function CopySnippet({ code }) {
  const shopify = useAppBridge();
  const [copied, setCopied] = useState(false);
  const timer = useRef(null);

  useEffect(() => () => clearTimeout(timer.current), []);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code);
    } catch {
      const area = Object.assign(document.createElement("textarea"), { value: code });
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.append(area);
      area.select();
      document.execCommand("copy");
      area.remove();
    }
    setCopied(true);
    shopify.toast.show("HTML snippet copied");
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), 2000);
  };

  return (
    <div className="co-snippet">
      <code>{code}</code>
      <button type="button" className="co-btn co-btn--glass co-btn--small" onClick={copy}>
        {copied ? "Copied" : "Copy"}
      </button>
    </div>
  );
}

function Article({ article: a, themeEditorUrl, manualEmbedUrl }) {
  return (
    <article className="co-guide">
      <h3>{a.title}</h3>
      {a.text && <p>{a.text}</p>}
      {a.snippet && <CopySnippet code={a.snippet} />}
      {a.steps && (
        <ol>
          {a.steps.map((s) => (
            <li key={s}>{s}</li>
          ))}
        </ol>
      )}
      {a.list && (
        <ul>
          {a.list.map((s) => (
            <li key={s}>{s}</li>
          ))}
        </ul>
      )}
      {a.tip && <p className="co-guide__tip">{a.tip}</p>}
      {a.action &&
        (a.action.theme || a.action.embed ? (
          <a
            className="co-link"
            href={a.action.embed ? manualEmbedUrl : themeEditorUrl}
            target="_blank"
            rel="noreferrer"
          >
            {a.action.label}
          </a>
        ) : (
          <Link className="co-link" to={a.action.to}>
            {a.action.label}
          </Link>
        ))}
    </article>
  );
}

export const headers = (headersArgs) => {
  return boundary.headers(headersArgs);
};
