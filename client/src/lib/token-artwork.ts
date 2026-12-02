// The picker uses small local copies of Sera's /stablecoins artwork. A filename
// match only affects its image. The selected chain's registry identifies the token.
const files = new Set(
  Object.keys(
    import.meta.glob("../../public/token-icons/*.webp", { query: "?url" }),
  ).map((path) => path.slice(path.lastIndexOf("/") + 1, -".webp".length)),
);

// These CLOB symbols use a different artwork filename in the webapp.
const aliases = new Map([
  ["aedz", "zandaed"],
  ["aryzeegbp", "egbp"],
  ["europ", "eurøp"],
  ["tneur", "tnuer"],
  ["usdt0", "usdt"],
]);

export const defaultTokenArtwork = "/token-icons/default.webp";

export function bundledTokenArtwork(symbol: string): string | undefined {
  const key = symbol.trim().toLowerCase();
  const filename = aliases.get(key) ?? key;
  return files.has(filename)
    ? `/token-icons/${encodeURIComponent(filename)}.webp`
    : undefined;
}
