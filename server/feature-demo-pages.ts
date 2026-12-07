import type { RequestHandler } from "express";
import { publicDemoRedirect } from "../shared/demo-routes";
import { integrationPath } from "../shared/integration-catalog";

export const featureDemoPages: RequestHandler = (req, res, next) => {
  if (req.method !== "GET" && req.method !== "HEAD") return next();
  const url = new URL("http://localhost" + req.originalUrl);
  let pathname: string;
  try {
    pathname = decodeURI(url.pathname);
  } catch {
    return next();
  }

  // Old merchant previews and Privy callbacks also open the original homepage.
  const merchantReturn = pathname === "/" &&
    ["addr", "privy_oauth_state", "privy_oauth_code"].some(key => url.searchParams.has(key));
  const destination = publicDemoRedirect(merchantReturn ? "/demo" : pathname, url.search);
  if (destination) {
    res.set("Cache-Control", "no-store");
    res.set("Referrer-Policy", "no-referrer");
    res.redirect(302, destination);
    return;
  }

  const route = integrationPath(pathname);
  const privatePage = pathname.startsWith("/pay/demo/") ||
    /^\/accept\/requests\/[^/]+\/?$/.test(pathname) ||
    (route?.flow === "accept" && !route.guide && url.searchParams.has("payment"));
  if (privatePage) {
    res.set("Cache-Control", "private, no-store");
    res.set("X-Robots-Tag", "noindex, nofollow");
    res.set("Referrer-Policy", "no-referrer");
  }
  next();
};
