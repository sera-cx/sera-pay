import { integrationPath } from "./integration-catalog";

type Search = string | URLSearchParams;

function testingEnabled(search: Search) {
  const values = new URLSearchParams(search).getAll("testing");
  return values.length === 1 && values[0] === "1";
}

export function isDemoAccessAllowed(hostname: string, search: Search) {
  return hostname === "::1" || /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(hostname)
    || testingEnabled(search);
}

export function isFeatureDemoPage(pathname: string, search: Search) {
  if (/^\/accept\/requests\/[^/]+\/?$/.test(pathname)) return true;
  const route = integrationPath(pathname);
  if (!route || route.guide) return false;
  return route.flow !== "accept" || !new URLSearchParams(search).has("payment");
}

export function withDemoAccess(path: string, search: Search) {
  if (!testingEnabled(search) || !path.startsWith("/") || path.startsWith("//")) return path;
  const target = new URL(path, "https://pay.sera.cx");
  const guide = integrationPath(target.pathname)?.guide;
  if (!guide && !isFeatureDemoPage(target.pathname, target.searchParams)) return path;
  target.searchParams.set("testing", "1");
  return target.pathname + target.search + target.hash;
}
