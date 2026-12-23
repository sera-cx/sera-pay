import { expect, it } from "vitest";
import { checkoutAttemptStatus, orderReceiveTarget, originalSwapInput } from "../client/src/lib/checkout-attempt";

const expected = { id: "prior", payer: "0xab", recipient: "0xcd", receiveCoin: "EURC", chainId: 1 };
const record = { txId: "prior", fromAddress: "0xAB", toAddress: "0xCd", coin: "EURC", chainId: 1, amount: "11.32" };

it("retires only a failed or canceled unsigned attempt and refreshes the same pending row", () => {
  for (const status of ["failed", "canceled"]) {
    expect(checkoutAttemptStatus({ ...record, status }, expected)?.next).toBe("clear");
  }
  expect(checkoutAttemptStatus({ ...record, status: "pending" }, expected)?.next).toBe("refresh");
});

it("never replaces a transaction with missing or inconsistent status", () => {
  expect(checkoutAttemptStatus(null, expected)).toBeNull();
  for (const change of [{ txId: "other" }, { fromAddress: "0xbc" }, { toAddress: "0x00" },
    { coin: "USDC" }, { chainId: 8453 }, { status: "unknown" }]) {
    expect(checkoutAttemptStatus({ ...record, status: "failed", ...change }, expected)).toBeNull();
  }
});

it("watches accepted attempts and reports only the recorded receive-coin amount", () => {
  for (const status of ["confirmed", "confirming", "received"]) {
    expect(checkoutAttemptStatus({ ...record, status }, expected)).toMatchObject({ next: "watch", amount: "11.32" });
    expect(checkoutAttemptStatus({ ...record, status, amount: undefined }, expected)).toMatchObject({ next: "watch", amount: null });
  }
});

it("recovers the signed request independently of the edited checkout input", () => {
  expect(originalSwapInput("signed:0xab:1:USDC:EURC:10:open")).toBe("10");
  expect(originalSwapInput("signed:0xab:1:USDC:EURC:10.12:9")).toBe("10.12");
  expect(originalSwapInput("malformed")).toBeUndefined();
});

it("uses the same itemized target for funding and paying with a tip", () => {
  expect(orderReceiveTarget("11", "10", "13", false)).toBe("14.3");
  expect(orderReceiveTarget("11", "10", "10", true)).toBe("11");
  expect(orderReceiveTarget("10", "10", "13", false)).toBe("13");
  expect(() => orderReceiveTarget("9", "10", "13", false)).toThrow("total changed");
});
