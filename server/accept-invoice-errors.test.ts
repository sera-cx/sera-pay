import { afterEach, describe, expect, it, vi } from "vitest";
import { createDemoInvoice, type WidgetToken } from "../client/src/pages/integrations/widget-api";
import type { WidgetNetwork } from "../shared/integration-widget";

const usdc: WidgetToken = {
  address: "0x" + "a".repeat(40), symbol: "USDC", decimals: 6, min_trade_amount_raw: "1",
};
const usdt: WidgetToken = { ...usdc, address: "0x" + "b".repeat(40), symbol: "USDT" };

vi.mock("../client/src/pages/integrations/checkout/currencyCalculator", () => ({
  loadSeraCurrencies: async () => [usdc, usdt].map(token => ({
    symbol: token.symbol, contractAddress: token.address, decimals: token.decimals,
  })),
}));

afterEach(() => vi.unstubAllGlobals());

describe.each<WidgetNetwork>(["sepolia", "live"])("%s Accept invoice errors", network => {
  const cases = [
    { amount: undefined, payment: undefined, route: "invoices" },
    { amount: "100", payment: undefined, route: "invoices" },
    { amount: "100", payment: { coin: usdt, amount: "89.99989" }, route: "invoices/preflight" },
  ];
  for (const { amount, payment, route } of cases) {
    it(`shows the service outage for ${amount ?? "open amount"} with ${payment?.coin.symbol ?? "Any coins"}`, async () => {
      const request = vi.fn(async () => Response.json({ errorCode: "DEMO_STORAGE_UNAVAILABLE" }, { status: 503 }));
      vi.stubGlobal("fetch", request);
      await expect(createDemoInvoice({
        network, coin: usdc, amount, payment, owner: "0x" + "c".repeat(40), accessToken: "test-login",
        reference: "", requestId: crypto.randomUUID(), singleUse: false, signal: new AbortController().signal,
      })).rejects.toThrow("payment link service is temporarily unavailable");
      expect(request).toHaveBeenCalledTimes(1);
      expect(request).toHaveBeenCalledWith(`/api/integration-demo/${network}/${route}`, expect.any(Object));
    });
  }
  it("explains an unavailable conversion separately from a store outage", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ errorCode: "no_liquidity" }, { status: 422 })));
    await expect(createDemoInvoice({
      network, coin: usdc, amount: "100", payment: { coin: usdt, amount: "100" },
      owner: "0x" + "c".repeat(40), accessToken: "test-login", reference: "", requestId: crypto.randomUUID(),
      singleUse: false, signal: new AbortController().signal,
    })).rejects.toThrow("No liquidity");
  });
});
