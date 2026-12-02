import { afterEach, describe, expect, it, vi } from "vitest";
import { loadOrderHistory, OrderHistoryWalletAccessRequired } from "../client/src/pages/integrations/order-history";

const owner = "0x" + "11".repeat(20);
const input = "0x" + "22".repeat(20);
const output = "0x" + "33".repeat(20);
const hash = "0x" + "44".repeat(32);
const tokens = [
  { address: input, symbol: "USDC", decimals: 6 },
  { address: output, symbol: "USDT", decimals: 6 },
];
const record = {
  trade_id: "id-7", owner_address: owner, order_type: "swap", status: "settled",
  from_token: input, to_token: output, base_token: output,
  amount: "1.500000", from_amount: "2000000", filled_base_amount: "1.500000", remaining_amount: "0E-18",
  created_at: "2026-11-26T12:01:10+00:00",
  settlement_summary: { status: "settled", total_fill_count: 1, pending_fill_count: 0, settled_fill_count: 1,
    failed_fill_count: 0, reverted_fill_count: 0, latest_tx_hash: hash },
  settlement_economics: { perspective_order_id: "id-7", balance_debits: [{ token_address: input, amount_raw: "1530000" }],
    balance_credits: [{ token_address: output, amount_raw: "1500000" }] },
};

function serve(data: unknown, status = 200) {
  const fetch = vi.fn().mockResolvedValue(Response.json(data, { status }));
  vi.stubGlobal("fetch", fetch);
  return fetch;
}
function read(flow: "swap" | "set-rate" = "swap", offset = 0) {
  return loadOrderHistory({ flow, network: "sepolia", owner, offset, signal: new AbortController().signal,
    getAccessToken: async () => "local-session", tokens });
}
afterEach(() => vi.unstubAllGlobals());

describe("owner and network scoped order history", () => {
  it("paginates by the number of results and shows exact net amounts from the correct order perspective", async () => {
    const fetch = serve({ trades: [record], total: 31 });
    const page = await read("swap", 10);
    expect(fetch.mock.calls[0][0]).toBe(`/api/integration-demo/sepolia/orders?owner_address=${owner}&type=swap&limit=10&offset=10`);
    expect(fetch.mock.calls[0][1]).toMatchObject({ credentials: "same-origin", cache: "no-store", headers: { Authorization: "Bearer local-session" } });
    expect(page).toMatchObject({ nextOffset: 11, rows: [{ title: "USDC → USDT", at: record.created_at,
      amount: "−1.53 USDC", amountDetail: "+1.5 USDT", status: "Settled", tone: "success", txHash: hash }] });
  });

  it.each([
    ["open scientific zero", "pending", "0E-18", "1.5", "Open"],
    ["partial", "pending", "1E-7", "1.4999999", "Partially filled"],
    ["matched", "matched", "1.5", "0E-18", "Matched · settling"],
    ["canceled after a fill", "cancelled", "1", "0.5", "Remainder canceled"],
    ["canceled before a fill", "canceled", "0", "1.5", "Canceled"],
    ["expired after a fill", "expired", "1", "0.5", "Remainder expired"],
    ["future state", "unrecognized_outcome", "0", "1.5", "Status unavailable"],
  ])("displays the limit order lifecycle for %s", async (_name, status, filled, remaining, label) => {
    serve({ trades: [{ ...record, order_type: "limit", status, filled_base_amount: filled,
      remaining_amount: remaining, settlement_summary: null }], total: 1 });
    const page = await read("set-rate");
    expect(page.rows[0]).toMatchObject({ status: label, amount: "2 USDC", amountDetail: "Order amount" });
    expect(page.rows[0].detail).toContain("of 1.5 USDT filled");
    expect(page.rows[0].tone).not.toBe("success");
    expect(page.nextOffset).toBeNull();
  });

  it.each([
    ["bid", input, output, "1.020000", "Buy USDT at 1.02 USDC per USDT"],
    ["ask", output, input, "0.980000", "Sell USDT at 0.98 USDC per USDT"],
  ])("shows the canonical limit price and remainder for a %s", async (side, from, to, price, expected) => {
    serve({ trades: [{ ...record, order_type: "limit", side, from_token: from, to_token: to,
      base_token: output, quote_token: input, price, remaining_amount: "0E-18" }], total: 1 });
    expect((await read("set-rate")).rows[0].terms).toEqual([expected, "0 USDT unfilled"]);
  });

  it.each([
    { settled_fill_count: 0 }, { total_fill_count: 2 }, { pending_fill_count: 1 }, { latest_tx_hash: "0x" + "0".repeat(64) },
  ])("withholds settlement and net amounts for incomplete fill evidence %j", async change => {
    serve({ trades: [{ ...record, settlement_summary: { ...record.settlement_summary, ...change } }], total: 1 });
    expect((await read()).rows[0]).toMatchObject({ status: "Checking settlement", tone: "pending", amount: "2 USDC", amountDetail: "Order amount" });
  });

  it.each([
    { ...record.settlement_economics, perspective_order_id: "another-order" },
    { ...record.settlement_economics, balance_debits: [{ token_address: output, amount_raw: "400" }] },
  ])("never attributes another order or token's debits to the wallet", async economics => {
    serve({ trades: [{ ...record, settlement_economics: economics }], total: 1 });
    expect((await read()).rows[0]).toMatchObject({ amount: "2 USDC", amountDetail: "Order amount" });
  });

  it.each([{ owner_address: output }, { order_type: "limit" }])("refuses mismatched identity for %j", async change => {
    serve({ trades: [{ ...record, ...change }], total: 1 });
    await expect(read()).rejects.toThrow("could not verify");
  });

  it("does not turn a credential error or an inconsistent page into empty history", async () => {
    serve({ code: "CLOB_CREDENTIAL_REQUIRED" }, 409);
    await expect(read()).rejects.toBeInstanceOf(OrderHistoryWalletAccessRequired);
    serve({ trades: [], total: 2 });
    await expect(read()).rejects.toThrow("History changed");
    serve({ trades: [], total: 0 });
    await expect(read()).resolves.toEqual({ rows: [], nextOffset: null });
  });
});
