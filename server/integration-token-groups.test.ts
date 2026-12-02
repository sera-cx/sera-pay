import { describe, expect, it } from "vitest";
import {
  currencyName,
  groupTokens,
  tokenCurrencyCode,
} from "../client/src/pages/integrations/token-groups";
import type { WidgetToken } from "../client/src/pages/integrations/widget-api";

function token(
  symbol: string,
  currency: string | undefined,
  id: number,
): WidgetToken {
  return {
    symbol,
    currency,
    address: "0x" + id.toString(16).padStart(40, "0"),
    decimals: 6,
    min_trade_amount_raw: "1",
  };
}

const samples = [
  token("ZARP", "ZAR", 10),
  token("USDT", "USD", 11),
  token("USDC", " usd ", 12),
  token("JPYC", "JPY", 13),
  token("XSGD", "SGD", 14),
  token("EURC", "EUR", 15),
  token("GBPT", "GBP", 16),
  token("AUDD", "AUD", 17),
  token("USDC", "USD", 18),
];
const balances = new Map([
  [samples[0].address.toUpperCase(), 1n],
  [samples[2].address, 10n ** 24n],
  [samples[7].address, 0n],
]);

describe("grouped integration token selector", () => {
  it("uses the webapp fiat order and retains all contracts with the same symbol", () => {
    const groups = groupTokens(Object.freeze(samples), "", balances, false);
    expect(groups.map((g) => g.code)).toEqual([
      "USD",
      "EUR",
      "SGD",
      "GBP",
      "JPY",
      "AUD",
      "ZAR",
    ]);
    expect(groups[0]).toMatchObject({
      name: "US Dollar",
      flag: "🇺🇸",
      funded: false,
    });
    expect(groups[0].tokens).toEqual([samples[1], samples[2], samples[8]]);
    expect(groups[1].flag).toBe("🇪🇺");
  });

  it("partitions positive wallet balances first, preserving fiat groups in both sections", () => {
    const groups = groupTokens(samples, "", balances, true);
    const held = groups.filter((g) => g.funded);
    expect(held.map((g) => g.code)).toEqual(["USD", "ZAR"]);
    expect(held.flatMap((g) => g.tokens)).toEqual([samples[2], samples[0]]);
    expect(groups.filter((g) => !g.funded).map((g) => g.code)).toEqual([
      "USD",
      "EUR",
      "SGD",
      "GBP",
      "JPY",
      "AUD",
    ]);
    expect(groups[2].tokens).toEqual([samples[1], samples[8]]);
    expect(groups.flatMap((g) => g.tokens)).toHaveLength(samples.length);
    expect(groupTokens(samples, "", new Map(), true)).toEqual(
      groupTokens(samples, "", balances, false),
    );
  });

  it.each([
    [" chinese yuan ", "CNHT"],
    ["China", "CNHT"],
    ["TURKIYE", "TRYB"],
    ["Swiss", "VCHF"],
    ["Switzerland", "VCHF"],
    ["PHP", "PHPC"],
    ["Philippines", "PHPC"],
    ["PhPc", "PHPC"],
  ])("finds %s by peg, country, or ticker", (search, symbol) => {
    const tokens = [
      token("TRYB", "TRY", 16),
      token("CNHT", "CNH", 17),
      token("VCHF", "CHF", 18),
      token("PHPC", "PHP", 19),
    ];
    expect(
      groupTokens(tokens, search, new Map(), true).flatMap((g) =>
        g.tokens.map((t) => t.symbol),
      ),
    ).toEqual([symbol]);
  });

  it("allows a checksum or mixed-case address to disambiguate duplicate tickers", () => {
    const result = groupTokens(
      samples,
      samples[2].address.toUpperCase(),
      balances,
      true,
    );
    expect(result).toHaveLength(1);
    expect(result[0].tokens).toEqual([samples[2]]);
    expect(groupTokens(samples, "not registered", balances, false)).toEqual([]);
  });

  it("uses public token metadata first and handles missing or non-territorial pegs", () => {
    expect(tokenCurrencyCode(token("USDC", "eur", 1))).toBe("EUR");
    expect(tokenCurrencyCode(token("XSGD", undefined, 2))).toBe("SGD");
    const result = groupTokens(
      [
        token("NEW", undefined, 3),
        token("CFA-T", "CFA", 4),
        token("TEST", "Non fiat", 5),
      ],
      "",
      balances,
      false,
    );
    expect(result.map((g) => [g.code, g.flag])).toEqual([
      ["CFA", "🌐"],
      ["NON FIAT", "🌐"],
      ["OTHER", "🌐"],
    ]);
    expect(currencyName("OTHER")).toBe("Other tokens");
    expect(currencyName("CFA")).toBe("CFA Franc");
  });
});
