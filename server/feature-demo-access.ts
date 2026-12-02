import type { RequestHandler } from "express";
import { isDemoAccessAllowed, isFeatureDemoPage } from "../shared/demo-access";

export const featureDemoAccess: RequestHandler = (req, res, next) => {
  if (req.method !== "GET" && req.method !== "HEAD") return next();
  const url = new URL("http://localhost" + req.originalUrl);
  let pathname = url.pathname;
  try {
    pathname = decodeURI(pathname);
  } catch { /* A malformed path cannot match a demo route. */ }
  // A customer can open a signed payment link without the merchant's testing
  // flag. Its path contains the signed terms, so keep it out of caches/referrers.
  if (pathname.startsWith("/pay/demo/")) {
    res.set("Cache-Control", "private, no-store");
    res.set("X-Robots-Tag", "noindex, nofollow");
    res.set("Referrer-Policy", "no-referrer");
    return next();
  }
  if (!isFeatureDemoPage(pathname, url.searchParams)) return next();

  res.set("Cache-Control", "private, no-store");
  res.set("X-Robots-Tag", "noindex, nofollow");
  // Only a direct local connection can use the localhost exception. Public
  // reverse proxies may forward requests to a loopback listener.
  const peer = req.socket.remoteAddress;
  const local = peer === "::1" || peer === "127.0.0.1" || peer === "::ffff:127.0.0.1";
  const proxied = req.get("Forwarded") || req.get("X-Forwarded-Host") || req.get("X-Forwarded-For");
  const host = local && !proxied ? req.get("host") ?? "" : "";
  if (!isDemoAccessAllowed(host, url.searchParams)) {
    res.status(404).type("text").send("Page not found");
    return;
  }
  next();
};
