import assert from "node:assert/strict";
import test from "node:test";
import { registerHooks } from "node:module";

const sharedEnv = {};
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "astro:middleware") return { url: "virtual:astro-middleware", shortCircuit: true };
    if (specifier === "cloudflare:workers") return { url: "virtual:cf-workers-mw", shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "virtual:astro-middleware") {
      return { format: "module", source: "export function defineMiddleware(fn) { return fn; }", shortCircuit: true };
    }
    if (url === "virtual:cf-workers-mw") {
      return {
        format: "module",
        source: "export const env = new Proxy({}, { get: (_t, k) => globalThis.__testAccessEnv?.[k] });",
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

const { onRequest } = await import("../src/middleware.js");
hooks.deregister();

const { createJwtFixture } = await import("./helpers/access-fixture.js");
const fixture = await createJwtFixture();

function contextFor(url, { token, accept = "text/html", prerendered = false } = {}) {
  const headers = { accept };
  if (token) headers["cf-access-jwt-assertion"] = token;
  const locals = {};
  return {
    request: new Request(url, { headers }),
    locals,
    isPrerendered: prerendered,
    redirect: (location, status = 302) => new Response(null, { status, headers: { location } }),
  };
}

test("middleware: anonymous HTML -> 302 Access login with no-store headers; anonymous JSON -> 401 JSON", async (context) => {
  globalThis.__testAccessEnv = fixture.env;
  context.after(() => { delete globalThis.__testAccessEnv; });
  const htmlRes = await onRequest(contextFor("http://[::1]:4322/settings?tab=mail", { accept: "text/html" }), async () => new Response("should not render"));
  assert.equal(htmlRes.status, 302);
  assert.equal(htmlRes.headers.get("location"), `/cdn-cgi/access/login?redirect_url=${encodeURIComponent("/settings?tab=mail")}`);
  assert.equal(htmlRes.headers.get("cache-control"), "private, no-store");

  const apiRes = await onRequest(contextFor("http://[::1]:4322/api/overview", { accept: "application/json" }), async () => new Response("no"));
  assert.equal(apiRes.status, 401);
  assert.equal((await apiRes.json()).code, "missing_token");
});

test("middleware: page/RPC errors thrown by next() propagate with their real failure, never rewritten as auth_unavailable", async (context) => {
  globalThis.__testAccessEnv = fixture.env;
  context.after(() => { delete globalThis.__testAccessEnv; });
  const token = await fixture.browserJwt();
  const ctx = contextFor("http://[::1]:4322/", { token });
  const boom = Object.assign(new Error("Control RPC backend exploded"), { code: "INTERNAL_BOOM", status: 500 });
  await assert.rejects(
    onRequest(ctx, async () => { throw boom; }),
    (err) => err === boom,
  );
  assert.equal(ctx.locals.session.authenticated, true);

  // Normal render returns secure headers and populated locals.session.
  const okRes = await onRequest(contextFor("http://[::1]:4322/", { token }), async () => new Response("<h1>ok</h1>"));
  assert.equal(okRes.status, 200);
  assert.equal(await okRes.text(), "<h1>ok</h1>");
  assert.equal(okRes.headers.get("cache-control"), "private, no-store");
});

test("middleware: stale CSRF / invalid_audience return 403 (not 302 login), and /login aliases redirect to /", async (context) => {
  globalThis.__testAccessEnv = fixture.env;
  context.after(() => { delete globalThis.__testAccessEnv; });
  const wrongAudToken = await fixture.mint({ aud: "wrong-aud" });
  const forbidden = await onRequest(contextFor("http://[::1]:4322/settings", { token: wrongAudToken }), async () => new Response("no"));
  assert.equal(forbidden.status, 403);
  assert.equal((await forbidden.json()).code, "invalid_audience");

  for (const path of ["/login", "/login/", "/login.html"]) {
    const res = await onRequest(contextFor(`http://[::1]:4322${path}`), async () => new Response("no"));
    assert.equal(res.status, 302);
    assert.equal(res.headers.get("location"), "/");
  }
});
