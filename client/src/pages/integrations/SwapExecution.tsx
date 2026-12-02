import { useEffect, useRef, useState } from "react";
import { formatUnits } from "viem";
import { useQueryClient } from "@tanstack/react-query";
import type { WidgetNetwork } from "@shared/integration-widget";
import { useWidgetSession } from "./WidgetSession";
import { getWidgetQuote, widgetNetworkConfig } from "./widget-api";
import { historyQueryKey } from "./transaction-history-types";
import {
  DemoSwapReadError,
  executeDemoSwap,
  prepareDemoSwapApproval,
  swapApprovalAmount,
  readDemoSwapStatus,
  swapAttemptSchema,
  type DemoSwapReview,
  type SwapAttempt,
} from "./swap-execution";

type Props = {
  network: WidgetNetwork;
  owner: string;
  canSign: boolean;
  hasWalletAccess?: boolean;
  onEnableAccess?: () => void;
  enablingAccess?: boolean;
  walletBalance?: bigint;
  review?: DemoSwapReview | null;
  onRefresh: () => void;
  onReset: () => void;
  onLockChange: (locked: boolean) => void;
};

type Progress =
  | Awaited<ReturnType<typeof readDemoSwapStatus>>
  | { status: "allowance-ready" };

function attemptTitle(attempt: SwapAttempt, progress: Progress | null) {
  if (progress?.status === "settled") return "Swap settled";
  if (progress?.status === "failed") {
    if (progress.outcome === "expired") return "Swap expired";
    if (progress.outcome === "canceled") return "Swap canceled";
    return "Swap failed";
  }
  if (progress?.status === "allowance-ready") return "Allowance updated";
  if (attempt.kind === "approval") return "Checking token allowance";
  if (progress?.status === "pending" && progress.settling) return "Swap matched · settling";
  if (attempt.tradeId && (attempt.acknowledged !== false || progress?.status === "pending")) return "Swap submitted";
  return "Checking signed swap";
}

export function SwapExecution({
  network,
  owner,
  canSign,
  hasWalletAccess, onEnableAccess, enablingAccess,
  walletBalance,
  review,
  onRefresh,
  onReset,
  onLockChange,
}: Props) {
  const session = useWidgetSession();
  const queryClient = useQueryClient();
  const key = "sera:swap-attempt:" + network + ":" + owner.toLowerCase();
  const [attempt, setAttempt] = useState<SwapAttempt | null>(() => {
    try {
      const parsed = swapAttemptSchema.parse(
        JSON.parse(sessionStorage.getItem(key) ?? "null"),
      );
      return parsed.owner.toLowerCase() === owner.toLowerCase() ? parsed : null;
    } catch {
      return null;
    }
  });
  const [approval, setApproval] = useState<
    Awaited<ReturnType<typeof prepareDemoSwapApproval>> | undefined
  >(undefined);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [working, setWorking] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [check, setCheck] = useState(0);
  const [expired, setExpired] = useState(false);
  const [checking, setChecking] = useState(false);
  const [allowDismiss, setAllowDismiss] = useState(false);
  const [confirmDismiss, setConfirmDismiss] = useState(false);
  const active = useRef<AbortController | null>(null);
  const latest = useRef(session);
  latest.current = session;
  const historyTradeId = attempt?.kind === "swap" ? attempt.tradeId : null;
  const historyStatus = progress?.status === "pending" && progress.settling ? "matched" : progress?.status;
  useEffect(() => {
    if (historyTradeId) void queryClient.invalidateQueries({ queryKey: historyQueryKey("swap", network, owner) });
  }, [historyTradeId, historyStatus, network, owner, queryClient]);
  useEffect(() => () => active.current?.abort(), []);
  useEffect(() => {
    onLockChange(working || !!attempt);
    return () => onLockChange(false);
  }, [working, !!attempt, onLockChange]);
  useEffect(() => {
    setError("");
    setApproval(undefined);
    setExpired(!!review && review.expiresAt <= Date.now());
    if (!review) return;
    const timer = window.setTimeout(
      () => setExpired(true),
      Math.max(0, review.expiresAt - Date.now()),
    );
    return () => window.clearTimeout(timer);
  }, [review]);

  function save(next: SwapAttempt) {
    try {
      sessionStorage.setItem(key, JSON.stringify(next));
    } catch {
      throw new Error(
        "Enable session storage so this signed swap can be tracked.",
      );
    }
    setAttempt(next);
  }

  const insufficientWallet =
    !!review &&
    walletBalance !== undefined &&
    walletBalance < BigInt(review.quote.routeParams.initialDepositAmount);
  async function execute() {
    if (!review || active.current || attempt || !canSign || insufficientWallet)
      return;
    const controller = new AbortController();
    active.current = controller;
    setWorking(true);
    setError("");
    try {
      const bearer = await session.getAccessToken?.();
      if (!bearer) throw new Error("Log in again to review this swap.");
      if (swapApprovalAmount(review) !== null && !approval) {
        setMessage("Preparing the token approval…");
        const transaction = await prepareDemoSwapApproval(
          review,
          owner,
          bearer,
        );
        controller.signal.throwIfAborted();
        setApproval(transaction);
        return;
      }
      const provider = await session.getWalletProvider?.(widgetNetworkConfig[network].chainId, controller.signal);
      if (!provider)
        throw new Error("Reconnect the wallet shown in this review.");
      await executeDemoSwap({
        review,
        owner,
        bearer,
        provider,
        reviewedApproval: approval,
        signal: controller.signal,
        onAttempt: save,
        onStep: setMessage,
      });
    } catch (failure) {
      if (controller.signal.aborted) return;
      if (
        failure instanceof DemoSwapReadError &&
        failure.rejectedBeforeSubmission
      ) {
        sessionStorage.removeItem(key);
        setAttempt(null);
        setExpired(true);
        void queryClient.invalidateQueries({
          queryKey: ["widget-balances", network, owner.toLowerCase()],
        });
      }
      const rejected =
        typeof failure === "object" &&
        failure &&
        "code" in failure &&
        Number(failure.code) === 4001;
      setError(
        rejected
          ? "Wallet request canceled."
          : failure instanceof Error
            ? failure.message
            : "The wallet request could not be completed.",
      );
    } finally {
      active.current = null;
      if (!controller.signal.aborted) {
        setWorking(false);
        setMessage("");
      }
    }
  }

  useEffect(() => {
    if (!attempt || working || (hasWalletAccess === false && attempt.kind === "swap")) {
      setChecking(false);
      return;
    }
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let count = 0;
    setProgress(null);
    const poll = async () => {
      setChecking(true);
      try {
        const bearer = await latest.current.getAccessToken?.();
        if (!bearer) throw new Error("Log in again to check this swap.");
        controller.signal.throwIfAborted();
        if (attempt.kind === "approval") {
          const fresh = await getWidgetQuote(
            network,
            owner,
            bearer,
            attempt.input,
            attempt.output,
            BigInt(attempt.maxInput),
            controller.signal,
          );
          controller.signal.throwIfAborted();
          const updated = fresh.review?.quote;
          const permission = updated?.permit;
          const needed = updated
            ? BigInt(updated.routeParams.initialDepositAmount)
            : null;
          if (
            needed !== null &&
            (needed === 0n ||
              (permission &&
                permission.spender === attempt.spender &&
                (BigInt(permission.currentAllowanceRaw) >= needed ||
                  (attempt.amount === "0" &&
                    BigInt(permission.currentAllowanceRaw) === 0n))))
          ) {
            setProgress({ status: "allowance-ready" });
            setError("");
            return;
          }
        } else {
          const next = await readDemoSwapStatus(
            network,
            attempt,
            bearer,
            controller.signal,
          );
          controller.signal.throwIfAborted();
          setProgress(next);
          if (next.tradeId && !attempt.tradeId)
            save({ ...attempt, tradeId: next.tradeId });
          if (next.status === "settled" || next.status === "failed") {
            setError("");
            void queryClient.invalidateQueries({
              queryKey: ["widget-balances", network, owner.toLowerCase()],
            });
            return;
          }
        }
        setError("");
      } catch (failure) {
        if (controller.signal.aborted) return;
        setError(
          failure instanceof DemoSwapReadError
            ? failure.message
            : "Status is unavailable. You can check this attempt again.",
        );
      } finally {
        if (!controller.signal.aborted) setChecking(false);
      }
      // Slow or ambiguous indexed receipts remain recoverable with a manual check.
      if (++count < 12 && !controller.signal.aborted)
        timer = setTimeout(poll, 5000);
    };
    void poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [attempt, working, network, owner, check, queryClient, key, hasWalletAccess]);

  useEffect(() => {
    if (!attempt) return;
    const timer = setTimeout(() => setAllowDismiss(true), 60000);
    return () => clearTimeout(timer);
  }, [attempt]);

  function clearAttempt() {
    sessionStorage.removeItem(key);
    setAttempt(null);
    setProgress(null);
    setAllowDismiss(false);
    setConfirmDismiss(false);
    setError("");
    onLockChange(false);
    if (progress?.status === "allowance-ready") onRefresh();
    else onReset();
  }

  if (attempt) {
    const resolved =
      progress?.status === "settled" ||
      progress?.status === "failed" ||
      progress?.status === "allowance-ready";
    const id =
      attempt.kind === "approval"
        ? attempt.hash
        : (attempt.tradeId ?? attempt.quoteUuid);
    return (
      <div className="si-widget-output" aria-live="polite">
        <strong>{attemptTitle(attempt, progress)}</strong>
        <dl className="si-widget-summary">
          <div>
            <dt>Network</dt>
            <dd>{widgetNetworkConfig[network].name}</dd>
          </div>
          <div>
            <dt>
              {attempt.kind === "approval"
                ? "Approval transaction"
                : attempt.tradeId
                  ? "Trade ID"
                  : "Quote ID"}
            </dt>
            <dd>{id}</dd>
          </div>
          {progress?.status === "settled" && (
            <>
              <div>
                <dt>Sent</dt>
                <dd>
                  {formatUnits(
                    BigInt(progress.settled.actualPayRaw),
                    attempt.input.decimals,
                  )}{" "}
                  {attempt.input.symbol}
                </dd>
              </div>
              <div>
                <dt>Received</dt>
                <dd>
                  {formatUnits(
                    BigInt(progress.settled.actualReceiveRaw),
                    attempt.output.decimals,
                  )}{" "}
                  {attempt.output.symbol}
                </dd>
              </div>
              <div>
                <dt>Settlement transaction</dt>
                <dd>{progress.settled.txHash}</dd>
              </div>
            </>
          )}
        </dl>
        {message && <p>{message}</p>}
        {error && (
          <p className="si-widget-error" role="alert">
            {error}
          </p>
        )}
        {resolved ? (
          <button type="button" className="si-button" onClick={clearAttempt}>
            {progress?.status === "allowance-ready"
              ? "Review a fresh quote"
              : "Start another swap"}
          </button>
        ) : (
          <>
            <p>
              {attempt.kind === "approval"
                ? "Waiting for Sera to see the signed allowance change."
                : hasWalletAccess === false
                  ? "Enable wallet access to follow this signed swap. Your existing order will be checked."
                  : progress?.status === "unknown"
                    ? "Sera has not located the signed swap yet. Check this attempt again before starting another."
                    : "Checking Sera’s order and fills for settlement."}
            </p>
            {hasWalletAccess === false && attempt.kind === "swap" ? (
              onEnableAccess && <button type="button" className="si-button" disabled={working || enablingAccess}
                onClick={onEnableAccess}>{enablingAccess ? "Opening wallet…" : "Enable status tracking"}</button>
            ) : (
            <button
              type="button"
              className="si-button"
              disabled={working || checking}
              onClick={() => setCheck((value) => value + 1)}
            >
              {checking ? "Checking status…" : "Check status"}
            </button>
            )}
            {allowDismiss && (
              <button
                type="button"
                className="si-button"
                onClick={() =>
                  confirmDismiss ? clearAttempt() : setConfirmDismiss(true)
                }
              >
                {confirmDismiss
                  ? "I checked my wallet. Close tracking"
                  : "Close tracking"}
              </button>
            )}
            {confirmDismiss && (
              <p>
                The signed action may still settle. Check your wallet before
                starting another swap.
              </p>
            )}
          </>
        )}
      </div>
    );
  }
  if (!review) return null;
  const approvalAmount = swapApprovalAmount(review);
  const approve = approvalAmount !== null;
  const reset = approval?.reset === true;
  return (
    <div className="si-widget-output" aria-live="polite">
      {!expired && !canSign && (
        <p>
          {approve ? "Enable wallet access to prepare the token approval." : "Reconnect the wallet used for this quote to sign the swap."}
        </p>
      )}
      {!expired && !canSign && approve && onEnableAccess && (
        <button type="button" className="si-button" disabled={enablingAccess || working} onClick={onEnableAccess}>
          {enablingAccess ? "Opening wallet…" : "Enable wallet access"}
        </button>
      )}
      {!expired && canSign && insufficientWallet && (
        <p className="si-widget-error">
          Your wallet balance is below the amount this quote needs from the
          wallet.
        </p>
      )}
      {approve && (
        <p>
          {reset
            ? "Reset the existing allowance before approving the new amount."
            : "Approve the exact token amount to fund this swap."}{" "}
          This Ethereum transaction requires gas.
        </p>
      )}
      {!expired && approve && approval && (
        <dl className="si-widget-summary">
          <div>
            <dt>Token allowance</dt>
            <dd>
              {formatUnits(reset ? 0n : approvalAmount!, review.input.decimals)}{" "}
              {review.input.symbol}
            </dd>
          </div>
          <div>
            <dt>Maximum network fee</dt>
            <dd>
              {formatUnits(
                BigInt(approval.transaction.gas) *
                  BigInt(approval.transaction.maxFeePerGas),
                18,
              )}{" "}
              ETH
            </dd>
          </div>
        </dl>
      )}
      {!expired &&
        !approve &&
        review.quote.permit?.authorizationKind === "permit" && (
          <p>
            Your wallet will ask for a token permit and then the swap signature.
          </p>
        )}
      {error && (
        <p className="si-widget-error" role="alert">
          {error}
        </p>
      )}
      <button
        type="button"
        className="si-button si-primary si-widget-submit"
        disabled={working || (!expired && (!canSign || insufficientWallet))}
        onClick={expired ? onRefresh : () => void execute()}
      >
        {working
          ? message || "Opening wallet…"
          : expired
            ? "Refresh quote"
            : approve && !approval
              ? "Review token approval"
              : reset
                ? "Sign allowance reset"
                : approve
                  ? "Approve " + review.input.symbol
                  : "Sign swap on " + widgetNetworkConfig[network].name}
      </button>
    </div>
  );
}
