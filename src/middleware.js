import { defineMiddleware } from "astro:middleware";
import { env } from "cloudflare:workers";

function secureHeaders(response) {
  response.headers.set("Cache-Control", "private, no-store");
  response.headers.set("CDN-Cache-Control", "no-store");
  response.headers.set("X-Content-Type-Options", "nosniff");
  response.headers.set("X-Frame-Options", "SAMEORIGIN");
  response.headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  return response;
}

export const onRequest = defineMiddleware(async ({ request, url, redirect, routePattern, locals }, next) => {
  // Prerendered routes at build time have no runtime DO bindings; keep a safe
  // null session so any future prerendered page can read Astro.locals.session.
  if (!env.AUTOMATION) {
    locals.session = null;
    return next();
  }
  const response = await env.AUTOMATION.getByName("primary").fetch(new Request(new URL("/api/auth/session", url), {
    headers: { cookie: request.headers.get("cookie") ?? "" },
  }));
  const session = response.ok ? await response.json() : null;
  locals.session = session
    ? session.authenticated
      ? {
          authenticated: true,
          configured: session.configured !== false,
          csrfToken: session.csrfToken ?? null,
          expiresAt: session.expiresAt ?? null,
        }
      : {
          authenticated: false,
          configured: session.configured !== false,
          csrfToken: null,
          expiresAt: null,
        }
    : { authenticated: false, configured: false, csrfToken: null, expiresAt: null };

  // Use routePattern (not pathname) so /login/, /login.html and query strings
  // all share the login route's redirect behavior.
  const isLoginRoute = routePattern === "/login";
  if (!isLoginRoute && !locals.session.authenticated) return secureHeaders(redirect("/login", 302));
  if (isLoginRoute && locals.session.authenticated) return secureHeaders(redirect("/", 302));
  return secureHeaders(await next());
});
