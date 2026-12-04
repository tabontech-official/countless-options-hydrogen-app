import { authenticate } from "../shopify.server";

// Base App Proxy route (/proxy, mapped from /apps/countless-options in shopify.app.toml).
// Handles Shopify proxy probes cleanly without triggering React Router "No route matches" errors
// or touching the database for unsigned bot/crawler requests.
async function handleProxyRoot(request) {
  const url = new URL(request.url);
  if (!url.searchParams.has("signature")) {
    return new Response("Not Found", { status: 404 });
  }
  await authenticate.public.appProxy(request);
  return Response.json({ ok: true });
}

export const loader = async ({ request }) => handleProxyRoot(request);
export const action = async ({ request }) => handleProxyRoot(request);
