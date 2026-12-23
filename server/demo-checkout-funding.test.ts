import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { verifyDemoFunding } from "../client/src/pages/integrations/checkout/funding";

const payer = "0x" + "11".repeat(20);
const coin = {
  symbol: "USDC", name: "USD Coin", currency: "USD", decimals: 6,
  contractAddress: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", icon: "US", region: "Americas",
  minTradeAmount: 1,
};
const read = vi.fn();
const request = vi.fn();
const check = {
  payer, currentPayer: () => payer, refetch: read, supportsRawSigning: true,
  payCoin: coin, payAmount: "10", receiveCoin: "USDC",
};
const conversion = { ...check, receiveCoin: "XSGD", receiveAmount: "13" };
const quoted = (maximumPayAmount: string, payAmount = "9.95", receiveAmount = "13") =>
  request.mockResolvedValueOnce(Response.json({ payAmount, receiveAmount, maximumPayAmount }));

describe("demo checkout funding authorization", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", request);
    read.mockResolvedValue({ data: { wallet: new Map() }, isError: false });
  });
  afterEach(() => { vi.resetAllMocks(); vi.unstubAllGlobals(); });

  it("requires a fresh authenticated snapshot even after a successful open", async () => {
    await expect(verifyDemoFunding(check)).resolves.toBeUndefined();
    read.mockResolvedValueOnce({ data: {}, isError: true }).mockResolvedValueOnce({ data: null, isError: false });
    await expect(verifyDemoFunding(check)).rejects.toThrow("wallet access");
    await expect(verifyDemoFunding(check)).rejects.toThrow("wallet access");
    expect(read).toHaveBeenCalledTimes(3);
    expect(request).not.toHaveBeenCalled();
  });

  it("rejects unverified raw signing, payer changes during reads and expired links", async () => {
    await expect(verifyDemoFunding({ ...check, supportsRawSigning: false })).rejects.toThrow("raw transfers");
    await expect(verifyDemoFunding({ ...check, expiresAt: Date.now() - 1 })).rejects.toThrow("expired");
    expect(read).not.toHaveBeenCalled();
    const currentPayer = vi.fn().mockReturnValueOnce(payer).mockReturnValue(null);
    await expect(verifyDemoFunding({ ...check, currentPayer })).rejects.toThrow("wallet changed");
  });

  it("refreshes receive-side estimates and refuses even a one-unit change in maximum", async () => {
    quoted("10.000000");
    quoted("10.000001");
    await expect(verifyDemoFunding(conversion)).resolves.toEqual({ maximumPayAmount: "10.000000", receiveAmount: "13" });
    await expect(verifyDemoFunding(conversion)).rejects.toThrow("conversion changed");
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[0][0]).toBe("/api/integration-demo/payment/estimate");
    expect(JSON.parse(request.mock.calls[0][1].body)).toEqual({
      side: "receive", payCoin: "USDC", receiveCoin: "XSGD", amount: "13", chainId: 1,
    });
  });

  it("requires a full 15-second conversion window before and after the estimate", async () => {
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    try {
      await expect(verifyDemoFunding({ ...conversion, expiresAt: start + 15_000 })).rejects.toThrow("too soon");
      expect(read).not.toHaveBeenCalled();
      request.mockImplementationOnce(async () => {
        clock.mockReturnValue(start + 5_000);
        return Response.json({ maximumPayAmount: "10", payAmount: "9.95", receiveAmount: "13" });
      });
      await expect(verifyDemoFunding({ ...conversion, expiresAt: start + 20_000 })).rejects.toThrow("too soon");
    } finally { clock.mockRestore(); }
  });

  it("uses the open payment maximum and applies the registry minimum only to trades", async () => {
    const open = { ...conversion, receiveAmount: undefined };
    quoted("10.03", "10");
    await expect(verifyDemoFunding(open)).resolves.toEqual({ maximumPayAmount: "10.03" });
    expect(JSON.parse(request.mock.calls[0][1].body)).toMatchObject({ side: "pay", amount: "10" });
    quoted("1.01", "0.99");
    await expect(verifyDemoFunding({ ...open, payAmount: "0.99" })).rejects.toThrow("Minimum amount");
    await expect(verifyDemoFunding({ ...check, payAmount: "0.99" })).resolves.toBeUndefined();
  });

  it("reprices menu items before funding and checks both sides of a tip", async () => {
    const refreshMenu = vi.fn().mockResolvedValue("13");
    await expect(verifyDemoFunding({ ...check, refreshMenu })).rejects.toThrow("order total changed");
    await expect(verifyDemoFunding({ ...check, refreshMenu, payAmount: "14" })).resolves.toEqual({
      maximumPayAmount: "14", receiveAmount: "14",
    });
    for (const maximum of ["11", "11.000001"]) {
      quoted("10");
      quoted("11", "11", "14");
      quoted(maximum, "10.99", "14");
      const result = verifyDemoFunding({ ...conversion, refreshMenu, payAmount: "11" });
      if (maximum === "11") await expect(result).resolves.toEqual({ maximumPayAmount: "11", receiveAmount: "14" });
      else await expect(result).rejects.toThrow("conversion changed");
    }
    expect(refreshMenu).toHaveBeenCalledTimes(4);
  });
});
