import { describe, expect, it } from "vitest";
import { parseAbi, encodeFunctionData, type Address } from "viem";
import {
  addSwapReview, isOwnDeposit, reviewedSwapBody, tradingErrorCode, validTradingRead,
} from "./widget-trading";
import { validateSeraDeploymentConfig } from "./sera-swap-quote";

const address = (digit: string) => ("0x" + digit.repeat(40)) as Address;
const owner = address("1");
const token = address("2");
const received = address("3");
const sor = address("4");
const config = validateSeraDeploymentConfig({
  chain_id: 11155111, sera_address: address("5"), vault_address: address("6"), sor_address: sor,
  eip712_domain: { name: "Sera", version: "1", chainId: 11155111, verifyingContract: address("5") },
}, 11155111);
const now = 1_800_000_000;
const request = {
  owner_address: owner, recipient: owner, from_token: token, to_token: received, from_amount: "20",
  expiration: now + 300, gas_mode: "receive_less",
};
const uuid = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const raw = {
  uuid, expires_at: now + 30, fee_breakdown: { gas_cost_usd: "0", gas_cost_from_token: "0" },
  route_params: { taker: owner, recipient: owner, uuid: "123", deadline: request.expiration,
    inputToken: token, outputToken: received, maxInputAmount: "20", minOutputAmount: "19", initialDepositAmount: "10" },
  permit: { token, spender: sor, value_raw: "10", current_allowance_raw: "10", permit_supported: false, permit_required: true },
};
const signature = "0x" + "11".repeat(65);
const args = { owner_address: owner, uuid, signature };

describe("Swap quote execution review", () => {
  it("binds a CLOB-issued quote to its exact chain, owner, UUID, expiry and authorization", () => {
    const { reviewToken } = addSwapReview(raw, request, config, now);
    const input = { ...args, reviewToken };
    expect(reviewedSwapBody(input, 11155111, now)).toEqual({ uuid, signature });
    expect(reviewedSwapBody(input, 1, now)).toBeNull();
    expect(reviewedSwapBody({ ...input, owner_address: address("9") }, 11155111, now)).toBeNull();
    expect(reviewedSwapBody({ ...input, uuid: crypto.randomUUID() }, 11155111, now)).toBeNull();
    expect(reviewedSwapBody(input, 11155111, raw.expires_at)).toBeNull();
    expect(reviewedSwapBody({ ...input, reviewToken: reviewToken + "-" }, 11155111, now)).toBeNull();
    expect(reviewedSwapBody({ ...input, permit_signature: signature, permit_deadline: request.expiration }, 11155111, now)).toBeNull();
  });
  it("requires a fresh quote after an approval and rejects excessive amounts", () => {
    const quote = { ...raw, permit: { ...raw.permit, current_allowance_raw: "0" } };
    const { reviewToken } = addSwapReview(quote, request, config, now);
    expect(reviewedSwapBody({ ...args, reviewToken }, 11155111, now)).toBeNull();
    expect(() => addSwapReview({ ...quote, permit: { ...quote.permit, value_raw: "20" } }, request, config, now)).toThrow();
    expect(() => addSwapReview({ ...raw, route_params: { ...raw.route_params, taker: address("7") } }, request, config, now)).toThrow();
  });
  it("binds the permit timestamp to the one returned for this quote", () => {
    const deadline = request.expiration;
    const domain = { name: "Stablecoin", version: "1", chainId: 11155111, verifyingContract: token };
    const types = { Permit: [
      { name: "owner", type: "address" }, { name: "spender", type: "address" },
      { name: "value", type: "uint256" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" },
    ] };
    const permit = { ...raw.permit, owner, permit_supported: true, current_allowance_raw: "0", nonce: "7",
      suggested_deadline: deadline, domain, eip712: { domain, types, primaryType: "Permit",
        message: { owner, spender: sor, value: "10", nonce: "7", deadline } } };
    const { reviewToken } = addSwapReview({ ...raw, permit }, request, config, now);
    const body = { ...args, reviewToken, permit_signature: signature, permit_deadline: deadline };
    expect(reviewedSwapBody(body, 11155111, now)).toEqual({ uuid, signature, permit_signature: signature, permit_deadline: deadline });
    expect(reviewedSwapBody({ ...args, reviewToken }, 11155111, now)).toBeNull();
    expect(reviewedSwapBody({ ...body, permit_deadline: deadline - 1 }, 11155111, now)).toBeNull();
  });
});

describe("Wallet-bound vault funding and account status", () => {
  it("rejects malformed, zero-amount, foreign-owner and noncanonical deposits", () => {
    const abi = parseAbi(["function depositFund(address token,address owner,uint256 amount)"]);
    const data = encodeFunctionData({ abi, functionName: "depositFund", args: [token, owner, 10n] });
    expect(isOwnDeposit(data, owner)).toBe(true);
    expect(isOwnDeposit(data, address("8"))).toBe(false);
    expect(isOwnDeposit(`${data}00`, owner)).toBe(false);
    const empty = encodeFunctionData({ abi, functionName: "depositFund", args: [token, owner, 0n] });
    expect(isOwnDeposit(empty, owner)).toBe(false);
  });
  it("rejects a fill tagged with another order's economics", () => {
    const item = { maker_order_id: uuid, taker_order_id: "other", settlement_economics: { perspective_order_id: "other" } };
    expect(validTradingRead("/fills/" + uuid, owner, { items: [item] })).toBe(false);
    expect(validTradingRead("/fills/" + uuid, owner, { items: [{ ...item, settlement_economics: null }] })).toBe(true);
    expect(validTradingRead("/orders/" + uuid, owner, { trade_id: uuid, owner_address: address("8") })).toBe(false);
  });
});

it("propagates explicit nested CLOB codes and never exposes arbitrary provider diagnostics", () => {
  expect(tradingErrorCode({ detail: { code: "INTENT_DEADLINE_EXPIRED", message: "internal" } })).toBe("INTENT_DEADLINE_EXPIRED");
  expect(tradingErrorCode({ detail: { code: "INVALID_PRECISION" } })).toBe("INVALID_PRECISION");
  expect(tradingErrorCode({ detail: { code: "APPROVAL_RESET_REQUIRED" } })).toBe("APPROVAL_RESET_REQUIRED");
  expect(tradingErrorCode({ error_code: "SOMETHING_PRIVATE", detail: "internal details" })).toBeUndefined();
});
