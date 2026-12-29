import { defineMiddleware } from "astro:middleware";
import { env } from "cloudflare:workers";
import { ACCESS_LOGIN_PATH, AccessAuthError, verifyAccessRequest } from "./access-auth.js";

function secureHeaders(response) {
  response.headers.set("Cache-Control", "private, no-store");
  response.headers.set("CDN-Cache-Control", "no-store");
  response.headers.set("X-Content-Type-Options", "nosniff");
  response.headers.set("X-Frame-Options", "SAMEORIGIN");
  response.headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  return response;
}

function isLoginPath(pathname) {
  const trimmed = pathname.replace(/\/+$/, "");
  return trimmed === "/login" || trimmed === "/login.html";
}

export const onRequest = defineMiddleware(async (context, next) => {
  const { request, redirect, locals } = context;
  // Prerendered routes at build time have no runtime Access environment; keep a
  // safe null session so any future prerendered page can read Astro.locals.session.
  if (context.isPrerendered) {
    locals.session = null;
    return next();
  }
  const url = new URL(request.url);
  if (isLoginPath(url.pathname)) return secureHeaders(redirect("/", 302));
  try {
    const verified = await verifyAccessRequest(request, env, "browser");
    locals.session = {
      authenticated: true,
      csrfToken: verified.csrfToken,
      expiresAt: verified.expiresAt,
    };
    return secureHeaders(await next());
  } catch (error) {
    const status = error instanceof AccessAuthError ? error.status : 503;
    if (status === 401 && (error.code === "missing_token" || error.code === "token_expired")) {
      const accept = request.headers.get("accept") ?? "";
      if (accept.includes("text/html")) {
        const returnTo = `${url.pathname}${url.search}`;
        return secureHeaders(redirect(`${ACCESS_LOGIN_PATH}?redirect_url=${encodeURIComponent(returnTo)}`, 302));
      }
      return secureHeaders(Response.json({ message: error.message }, { status: 401 }));
    }
    const message = error instanceof AccessAuthError ? error.message : "Authentication service unavailable";
    return secureHeaders(Response.json({ message }, { status }));
  }
});
