import { describe, expect, it } from "vitest";
import {
  clearAcceptParams, hasAcceptParams, isAcceptAmountDraft, readAcceptParams, writeAcceptParams, type AcceptUrlForm,
} from "../client/src/pages/integrations/accept-url";

const receive = { address: "0x" + "ab".repeat(20), symbol: "USDT", decimals: 6 };
const pay = { address: "0x" + "cd".repeat(20), symbol: "MYRT", decimals: 6 };
const tokens = [receive, pay];
const draft: AcceptUrlForm = {
  receiveToken: receive.address, receiveAmount: "1", payToken: pay.address, payAmount: "4.121257",
  amountSide: "receive", reference: "", expiry: "none", singleUse: false, advanced: false,
};
const read = (query: string) => readAcceptParams(new URLSearchParams(query), tokens);

describe("Accept share links", () => {
  it("formats both amounts and resolves token symbols from the selected network", () => {
    const url = new URL("https://pay.sera.cx/accept?utm_source=docs#form");
    url.search = writeAcceptParams(url.searchParams, "live", tokens, draft).toString();
    expect(url.searchParams.toString()).toBe("utm_source=docs&network=live&receiveToken=USDT&receiveAmount=1&payToken=MYRT&payAmount=4.121257");
    expect(url.hash).toBe("#form");
    expect(readAcceptParams(url.searchParams, tokens)).toEqual({ status: "valid", form: draft });
    const otherNetwork = tokens.map((token, i) => ({ ...token, address: "0x" + String(i + 1).repeat(40) }));
    expect(readAcceptParams(url.searchParams, otherNetwork)).toMatchObject({
      form: { receiveToken: otherNetwork[0].address, payToken: otherNetwork[1].address },
    });
  });

  it("keeps a unicode reference and symbolic, expiring, single-use settings across subsequent edits", () => {
    const reference = "收".repeat(59) + "+&=#%";
    const options = { ...draft, reference, expiry: "1h" as const, amountSide: "pay" as const, singleUse: true };
    const first = writeAcceptParams(new URLSearchParams(), "live", tokens, options);
    expect(read(first.toString())).toEqual({ status: "valid", form: options });
    const next = writeAcceptParams(first, "live", tokens, { ...draft, advanced: true });
    expect(next.has("reference")).toBe(false);
    expect(read(next.toString())).toEqual({ status: "valid", form: { ...draft, advanced: true } });
    expect(read("reference=inv-1")).toMatchObject({ form: { advanced: true, receiveAmount: "" } });
    expect(read("payToken=USDT")).toMatchObject({ form: { receiveAmount: "", payAmount: "", payToken: receive.address } });
  });

  it("supports customer choice, empty and in-progress amounts, and either input as the source of a conversion", () => {
    for (const receiveAmount of ["", "0", ".", ".5", "12."]) {
      const form = { ...draft, receiveAmount, payToken: "", payAmount: "" };
      const query = writeAcceptParams(new URLSearchParams(), "sepolia", tokens, form);
      expect(query.get("payToken")).toBe("any");
      expect(query.has("payAmount")).toBe(false);
      expect(read(query.toString())).toEqual({ status: "valid", form });
    }
    expect(read("payToken=myrt&payAmount=18")).toMatchObject({ form: { amountSide: "pay", receiveAmount: "", payAmount: "18" } });
    expect(read("payToken=myrt&payAmount=&amountSide=pay")).toMatchObject({ form: { amountSide: "pay", payAmount: "" } });
    expect(read("payToken=usdt&payAmount=4")).toMatchObject({ form: { amountSide: "receive", receiveAmount: "4", payAmount: "4" } });
    expect(read("payToken=usdt&receiveAmount=3&payAmount=99")).toMatchObject({ form: { receiveAmount: "3", payAmount: "3" } });
  });

  it("serializes a contract address for duplicate or reserved tickers and accepts mixed address casing", () => {
    const second = { ...pay, symbol: "usdt" };
    const reserved = { ...pay, symbol: "Any", address: "0x" + "ef".repeat(20) };
    const unusual = [receive, second, reserved];
    const form = { ...draft, payToken: reserved.address };
    const search = writeAcceptParams(new URLSearchParams(), "sepolia", unusual, form);
    expect(search.get("receiveToken")).toBe(receive.address);
    expect(search.get("payToken")).toBe(reserved.address);
    search.set("receiveToken", receive.address.toUpperCase());
    expect(readAcceptParams(search, unusual)).toEqual({ status: "valid", form });
    search.set("receiveToken", "USDT");
    expect(readAcceptParams(search, unusual).status).toBe("invalid");
  });

  it.each([
    "receiveToken=", "receiveToken=missing", "payToken=missing", "payToken=", "receiveToken=USDT&receiveToken=MYRT",
    "receiveAmount=4&receiveAmount=4", "singleUse=true&singleUse=false", "singleUse=off", "advanced=yes", "expiry=30d",
    "receiveAmount=1e10", "receiveAmount=-1", "receiveAmount=1.0000001", "payToken=MYRT&payAmount=2%2C750",
    "receiveAmount=1234567890123456789", "receiveAmount=" + "0".repeat(51), "reference=%00", "reference=" + "a".repeat(65),
    "payAmount=12", "payToken=any&payAmount=4", "amountSide=pay", "payToken=MYRT&amountSide=pay", "amountSide=other",
    "receiveAmount=&payToken=USDT&payAmount=25", "amountSide=pay&payToken=USDT&payAmount=&receiveAmount=25",
  ])("rejects a malformed or ambiguous Accept setup (%s)", query => {
    expect(read(query).status).toBe("invalid");
  });

  it("respects the registry decimals on both inputs", () => {
    const registry = [{ ...receive, decimals: 0 }, { ...pay, decimals: 1 }];
    for (const setup of ["receiveAmount=1.1", "payToken=MYRT&payAmount=2.11"]) {
      expect(readAcceptParams(new URLSearchParams(setup), registry).status).toBe("invalid");
    }
    expect(isAcceptAmountDraft("123456789012345678.100000", 18)).toBe(true);
    expect(isAcceptAmountDraft("123456789012345678.1000001", 18)).toBe(false);
  });

  it("removes only the editable form fields on reset and ignores unrelated parameters when reading", () => {
    const original = new URLSearchParams("network=live&utm_source=nav&receiveToken=USDT&singleUse=true");
    expect(hasAcceptParams(original)).toBe(true);
    const clean = clearAcceptParams(original);
    expect(clean.toString()).toBe("network=live&utm_source=nav");
    expect(hasAcceptParams(clean)).toBe(false);
    expect(read("wallet=anything&receiver=anything&apiKey=anything&network=live")).toEqual({ status: "none" });
    expect(original.has("receiveToken")).toBe(true);
  });
});
