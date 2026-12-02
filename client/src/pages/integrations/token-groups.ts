import { getStablecoinBySymbol } from "@/lib/stablecoins";
import type { WidgetToken } from "./widget-api";

const preferredCurrencies = ["USD", "EUR", "SGD", "GBP", "JPY"];
const currencyNames = new Intl.DisplayNames("en", {
  type: "currency",
  fallback: "none",
});
const regionNames = new Intl.DisplayNames("en", {
  type: "region",
  fallback: "none",
});

export function tokenCurrencyCode(token: WidgetToken): string {
  return (
    token.currency?.trim().toUpperCase() ||
    getStablecoinBySymbol(token.symbol)?.currency ||
    "OTHER"
  );
}

export function currencyName(code: string): string {
  if (code === "OTHER") return "Other tokens";
  if (code === "CFA") return "CFA Franc";
  return /^[A-Z]{3}$/.test(code) ? (currencyNames.of(code) ?? code) : code;
}

function currencyMarket(code: string, name: string) {
  // ISO fiat codes start with their issuing territory. X-prefixed codes
  // and the registry's CFA peg can cover several countries.
  if (
    name === code ||
    code === "OTHER" ||
    code === "CFA" ||
    code.startsWith("X")
  ) {
    return { region: "", flag: "🌐" };
  }
  const territory = code.slice(0, 2);
  const region = regionNames.of(territory);
  if (!region) return { region: "", flag: "🌐" };
  const flag = String.fromCodePoint(
    ...Array.from(territory, (c) => 0x1f1e6 + c.charCodeAt(0) - 65),
  );
  return { region, flag };
}

function normalizeSearch(value: string) {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
}

type TokenGroup = {
  code: string;
  name: string;
  flag: string;
  funded: boolean;
  tokens: WidgetToken[];
};

export function groupTokens(
  tokens: readonly WidgetToken[],
  search: string,
  balances: ReadonlyMap<string, bigint>,
  fundedFirst: boolean,
): TokenGroup[] {
  const fundedAddresses = new Set<string>();
  if (fundedFirst) {
    for (const [address, balance] of balances) {
      if (balance > 0n) fundedAddresses.add(address.toLowerCase());
    }
  }
  const query = normalizeSearch(search);
  const groups = new Map<string, TokenGroup>();
  for (const token of tokens) {
    const code = tokenCurrencyCode(token);
    const name = currencyName(code);
    const { region, flag } = currencyMarket(code, name);
    if (
      query &&
      ![token.symbol, token.address, code, name, region].some((field) =>
        normalizeSearch(field).includes(query),
      )
    )
      continue;
    const funded = fundedAddresses.has(token.address.toLowerCase());
    const key = `${funded}:${code}`;
    const group = groups.get(key);
    if (group) group.tokens.push(token);
    else groups.set(key, { code, name, flag, funded, tokens: [token] });
  }
  const rank = (code: string) => {
    if (code === "OTHER") return preferredCurrencies.length + 1;
    const index = preferredCurrencies.indexOf(code);
    return index < 0 ? preferredCurrencies.length : index;
  };
  return [...groups.values()].sort(
    (a, b) =>
      Number(b.funded) - Number(a.funded) ||
      rank(a.code) - rank(b.code) ||
      a.code.localeCompare(b.code),
  );
}
