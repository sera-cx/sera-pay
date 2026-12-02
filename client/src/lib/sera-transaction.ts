import { PaymentApiError } from "@/pages/integrations/checkout/payment";
import { assertSeraSigner, selectSeraChain, type SeraWalletProvider } from "./sera-signer";
import {
  decodeFunctionData,
  encodeFunctionData,
  erc20Abi,
  getAddress,
  keccak256,
  parseTransaction,
  parseAbi,
  recoverTransactionAddress,
  type Hex,
} from "viem";
import { z } from "zod";
import type { WidgetNetwork } from "@shared/integration-widget";

const quantity = z
  .union([
    z.string().regex(/^(0x[\da-f]+|\d+)$/i),
    z.number().int().nonnegative().safe(),
  ])
  .transform((v) => ("0x" + BigInt(v).toString(16)) as Hex);
const transactionSchema = z.object({
  chainId: quantity,
  nonce: quantity,
  gas: quantity,
  type: quantity,
  maxFeePerGas: quantity,
  maxPriorityFeePerGas: quantity,
  accessList: z.tuple([]).optional(),
  value: quantity,
  to: z.string().transform((v) => getAddress(v)),
  data: z
    .string()
    .regex(/^0x([0-9a-f]{2})+$/i)
    .transform((v) => v.toLowerCase() as Hex),
});
export type SeraUnsignedTransaction = z.output<typeof transactionSchema>;
export type { SeraWalletProvider } from "./sera-signer";
export const seraDepositAbi = parseAbi([
  "function depositFund(address token, address owner, uint256 amount)",
  "function depositFundWithPermit(address token, address owner, uint256 permitAmount, uint256 depositAmount, uint256 deadline, bytes signature)",
]);

export function reviewSeraDeposit(
  raw: unknown,
  network: WidgetNetwork,
  contract: string,
  owner: string,
  token: string,
  amount: bigint,
  permit?: { deadline: number; signature: Hex },
) {
  const tx = transactionSchema.parse(raw);
  const tokenAddress = getAddress(token);
  const depositor = getAddress(owner);
  const data = permit
    ? encodeFunctionData({
        abi: seraDepositAbi,
        functionName: "depositFundWithPermit",
        args: [
          tokenAddress,
          depositor,
          amount,
          amount,
          BigInt(permit.deadline),
          permit.signature,
        ],
      })
    : encodeFunctionData({
        abi: seraDepositAbi,
        functionName: "depositFund",
        args: [tokenAddress, depositor, amount],
      });
  if (
    amount <= 0n ||
    BigInt(tx.chainId) !== BigInt(network === "live" ? 1 : 11155111) ||
    tx.type !== "0x2" ||
    tx.value !== "0x0" ||
    BigInt(tx.gas) === 0n ||
    BigInt(tx.maxFeePerGas) < BigInt(tx.maxPriorityFeePerGas) ||
    tx.to !== getAddress(contract) ||
    tx.data !== data.toLowerCase()
  ) {
    throw new Error(
      "The deposit transaction differs from the reviewed funding amount or vault configuration.",
    );
  }
  return tx;
}
export function reviewSeraTransaction(
  raw: unknown,
  network: WidgetNetwork,
  kind: "transfer" | "approval",
  token: string,
  target: string,
  units: bigint,
) {
  const tx = transactionSchema.parse(raw);
  const decoded = decodeFunctionData({ abi: erc20Abi, data: tx.data });
  if (
    BigInt(tx.chainId) !== BigInt(network === "live" ? 1 : 11155111) ||
    tx.type !== "0x2" ||
    tx.value !== "0x0" ||
    BigInt(tx.gas) === 0n ||
    BigInt(tx.maxFeePerGas) < BigInt(tx.maxPriorityFeePerGas) ||
    tx.to !== getAddress(token) ||
    tx.data.length !== 138 ||
    decoded.functionName !== (kind === "approval" ? "approve" : "transfer") ||
    getAddress(String(decoded.args[0])) !== getAddress(target) ||
    decoded.args[1] !== units
  ) {
    throw new Error(
      "The unsigned transaction differs from the reviewed request.",
    );
  }
  return tx;
}

export class TransferNotSubmittedError extends Error {
  constructor(readonly hash: Hex, readonly walletAccessRequired: boolean, message: string) {
    super(message);
  }
}

export async function signAndSubmitSeraTransaction({
  network,
  kind,
  transaction,
  owner,
  provider,
  bearer,
  onSigned,
  checkout,
}: {
  network: WidgetNetwork;
  kind: "transfer" | "approval" | "deposit";
  transaction: SeraUnsignedTransaction;
  owner: string;
  provider: SeraWalletProvider;
  bearer: string;
  onSigned: (hash: Hex) => void;
  checkout?: { txId: string; authorization: string };
}) {
  const { chainId } = transaction;
  if (BigInt(chainId) !== BigInt(network === "live" ? 1 : 11155111))
    throw new Error("The transaction network changed.");
  await selectSeraChain(provider, Number(chainId));
  await assertSeraSigner(provider, owner, Number(chainId));
  let result: unknown;
  try {
    result = await provider.request({
      method: "eth_signTransaction",
      params: [{ from: owner, ...transaction }],
    });
  } catch (err: any) {
    if (
      [4200, -32601].includes(Number(err?.code)) ||
      /unsupported|not supported|not available|not implemented|does not exist/i.test(
        String(err?.message),
      )
    ) {
      throw new Error(
        "This wallet cannot sign raw transactions for Sera. Use a wallet that supports eth_signTransaction.",
      );
    }
    throw err;
  }
  const candidate =
    typeof result === "object" && result && "raw" in result
      ? result.raw
      : result;
  if (
    typeof candidate !== "string" ||
    !/^0x02(?:[0-9a-f]{2}){1,2047}$/i.test(candidate)
  )
    throw new Error(
      "Your wallet did not return signed transaction bytes for Sera.",
    );
  const raw = candidate as `0x02${string}`;
  const tx = parseTransaction(raw);
  const signer = await recoverTransactionAddress({
    serializedTransaction: raw,
  });
  if (
    tx.type !== "eip1559" ||
    signer.toLowerCase() !== owner.toLowerCase() ||
    BigInt(tx.chainId) !== BigInt(chainId) ||
    BigInt(tx.nonce ?? -1) !== BigInt(transaction.nonce) ||
    !tx.to ||
    getAddress(tx.to) !== transaction.to ||
    (tx.value ?? 0n) !== 0n ||
    tx.data?.toLowerCase() !== transaction.data ||
    (tx.accessList?.length ?? 0) !== 0 ||
    tx.gas !== BigInt(transaction.gas) ||
    tx.maxFeePerGas !== BigInt(transaction.maxFeePerGas) ||
    tx.maxPriorityFeePerGas !== BigInt(transaction.maxPriorityFeePerGas)
  ) {
    throw new Error(
      "The signed transaction differs from the reviewed request.",
    );
  }
  await assertSeraSigner(provider, owner, Number(chainId));
  const expectedHash = keccak256(raw);
  onSigned(expectedHash);
  const endpoint = kind === "transfer" ? "/transfer/send" : "/tx/send";
  const response = await fetch("/api/integration-demo/" + network + endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + bearer,
    },
    credentials: "same-origin",
    body: JSON.stringify({ raw_tx: raw, ...(checkout ? { checkout } : {}) }),
    signal: AbortSignal.timeout(15_000),
  });
  const data = await response.json().catch(() => null);
  if (checkout && response.status === 410 && data?.submitted === false &&
      data.errorCode === "checkout_link_expired") {
    throw new PaymentApiError(410, data.errorCode);
  }
  if (kind === "transfer" && !checkout && !response.ok && data?.submitted === false) {
    const needsAccess = data.code === "CLOB_CREDENTIAL_REQUIRED";
    const message = needsAccess ? "Transfer was not sent. Enable wallet access and review it again."
      : response.status === 401 ? "Transfer was not sent. Sign in again and review it."
      : response.status === 403 ? "Transfer was not sent. Reconnect the wallet shown in the review."
      : "Transfer was not sent. Review the details and try again.";
    throw new TransferNotSubmittedError(expectedHash, needsAccess, message);
  }
  if (!response.ok || data?.tx_hash?.toLowerCase() !== expectedHash) {
    throw new Error(
      "Sera's submission acknowledgment is unavailable. Check your wallet before sending again.",
    );
  }
  return expectedHash;
}

export async function prepareSeraApproval(
  network: WidgetNetwork,
  owner: string,
  token: string,
  spender: string,
  amount: bigint,
  bearer: string,
) {
  const response = await fetch(
    "/api/integration-demo/" + network + "/approve",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + bearer,
      },
      credentials: "same-origin",
      body: JSON.stringify({
        owner,
        token,
        spender,
        amount: amount.toString(),
      }),
      signal: AbortSignal.timeout(15000),
    },
  );
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw Object.assign(
      new Error("Sera could not build this token approval."),
      { status: response.status, code: body?.error_code },
    );
  }
  return reviewSeraTransaction(
    (await response.json()).tx,
    network,
    "approval",
    token,
    spender,
    amount,
  );
}

// A zero-first token rejects a positive replacement before a transaction can
// be built. Only offer a reset if Sera returns a reviewed approve(spender, 0).
export async function prepareSeraAllowanceChange(
  network: WidgetNetwork,
  owner: string,
  token: string,
  spender: string,
  amount: bigint,
  bearer: string,
) {
  function rejectedBuild(err: unknown) {
    return (
      err instanceof Error &&
      "status" in err &&
      [400, 422].includes(Number(err.status))
    );
  }
  try {
    return {
      reset: false,
      transaction: await prepareSeraApproval(
        network,
        owner,
        token,
        spender,
        amount,
        bearer,
      ),
    };
  } catch (err) {
    if (!rejectedBuild(err)) throw err;
    if (
      !(err instanceof Error) ||
      !("code" in err) ||
      !["APPROVAL_RESET_REQUIRED", "ALLOWANCE_INSUFFICIENT"].includes(
        String(err.code),
      )
    )
      throw new Error(
        "Sera could not build a replacement approval. Check the existing token allowance in your wallet, then refresh.",
      );
  }
  try {
    return {
      reset: true,
      transaction: await prepareSeraApproval(
        network,
        owner,
        token,
        spender,
        0n,
        bearer,
      ),
    };
  } catch (err) {
    if (!rejectedBuild(err)) throw err;
    throw new Error(
      "Sera could not build a replacement or reset for this token allowance. Clear the existing allowance in your wallet, then refresh.",
    );
  }
}
