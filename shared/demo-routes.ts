import { integrationPath } from "./integration-catalog";

/** Old merchant bookmarks and preview links point to the public feature routes. */
export function publicDemoRedirect(pathname: string, search: string, hash = ""): string | null {
  const merchantAlias = /^\/demo\/?$/.test(pathname);
  if (!merchantAlias && !integrationPath(pathname) && !/^\/accept\/requests\/[^/]+\/?$/.test(pathname)) return null;

  const params = new URLSearchParams(search);
  const hasFlag = params.has("testing");
  if (!merchantAlias && !hasFlag) return null;

  // Keep the original encoding of saved forms and login callbacks when possible.
  let query = search.replace(/^\?/, "");
  if (hasFlag) {
    params.delete("testing");
    query = params.toString();
  }
  return (merchantAlias ? "/accept" : pathname) + (query ? "?" + query : "") + hash;
}
