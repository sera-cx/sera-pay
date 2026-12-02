import { useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { formatEther } from "viem";
import { ZodError } from "zod";
import type { WidgetNetwork } from "@shared/integration-widget";
import { useWidgetSession } from "./WidgetSession";
import { historyQueryKey } from "./transaction-history-types";
import { widgetNetworkConfig, type WidgetToken } from "./widget-api";
import {
  cancelRateOrder,
  displayRateUnits,
  performRateStep,
  planRateStep,
  publishRateOrder,
  readRateProgress,
  recentRateOrders,
  rememberRateOrder,
  readRateStatus,
  reviewRateOrder,
  storeRateProgress,
  type RateOrderPreview,
  type RateProgress,
  type RateStep,
  type RateFundingReview,
} from "./set-rate-execution";

type Props = {
  network: WidgetNetwork;
  owner: string | null;
  order: RateOrderPreview | null;
  send?: WidgetToken | null;
  receive?: WidgetToken | null;
  onLockChange?: (locked: boolean) => void;
  onReset?: () => void;
  hasWalletAccess?: boolean;
  onEnableAccess?: () => void;
  enablingAccess?: boolean;
};
const buttons = {
  reset: "Reset vault allowance",
  approve: "Approve vault allowance",
  deposit: "Deposit to vault",
  "permit-deposit": "Authorize and deposit",
  publish: "Sign and place order",
} as const;
const orderLabels = {
  pending: "Open",
  matched: "Matched · settling",
  "checking-settlement": "Checking settlement",
  settled: "Settled",
  failed: "Failed",
  cancelled: "Cancelled",
  expired: "Expired",
} as const;
function orderTitle(order: Awaited<ReturnType<typeof readRateStatus>>) {
  const filled = /[1-9]/.test(order.filled_base_amount);
  if (order.status === "pending" && filled)
    return /[1-9]/.test(order.remaining_amount) ? "Partially filled" : "Filled · awaiting settlement";
  if (order.status === "cancelled" && filled) return "Remaining order canceled";
  if (order.status === "expired" && filled) return "Remaining order expired";
  if (order.status === "settled" && order.pending) return "Waiting for fill settlement";
  if (order.status === "settled" && order.failed) return order.failed === 1 ? "Order closed with a failed fill" : "Order closed with failed fills";
  if (order.status === "settled" && !order.settled) return "Waiting for fill settlement";
  return orderLabels[order.status];
}

function message(err: unknown) {
  if (err instanceof ZodError) return "Sera returned incomplete order details. Refresh to check again.";
  if (err instanceof TypeError || (err instanceof Error && err.name === "TimeoutError")) return "Sera is temporarily unavailable. Check this order again.";
  if (
    typeof err === "object" &&
    err &&
    "code" in err &&
    Number(err.code) === 4001
  )
    return "You declined the wallet request.";
  return err instanceof Error
    ? err.message
    : "Sera could not complete this request.";
}

export function SetRateExecution({
  network,
  owner,
  order,
  send,
  receive,
  onLockChange,
  onReset,
  hasWalletAccess, onEnableAccess, enablingAccess,
}: Props) {
  const session = useWidgetSession();
  const client = useQueryClient();
  const [progress, setProgress] = useState<RateProgress | null>(() =>
    owner ? readRateProgress(network, owner) : null,
  );
  const progressRef = useRef(progress);
  const [recent, setRecent] = useState(() =>
    owner ? recentRateOrders(network, owner) : [],
  );
  const [step, setStep] = useState<RateStep | null>(null);
  const [status, setStatus] = useState<Awaited<
    ReturnType<typeof readRateStatus>
  > | null>(null);
  const [error, setError] = useState("");
  const [actionError, setActionError] = useState("");
  const [cancelRequested, setCancelRequested] = useState(false);
  const [cancelRetryAt, setCancelRetryAt] = useState(0);
  useEffect(() => {
    if (!cancelRetryAt) return;
    const timer = setTimeout(() => setCancelRetryAt(0), Math.max(0, cancelRetryAt - Date.now()));
    return () => clearTimeout(timer);
  }, [cancelRetryAt]);
  const [notFound, setNotFound] = useState(false);
  const [sequence, setSequence] = useState(0);
  const [busy, setBusy] = useState(false);
  const [funding, setFunding] = useState<
    (RateFundingReview & { decide: (value: boolean) => void }) | null
  >(null);
  const [confirmClose, setConfirmClose] = useState(false);
  const [loading, setLoading] = useState(false);
  const action = useRef<AbortController | null>(null);
  const lockCallback = useRef(onLockChange);
  lockCallback.current = onLockChange;
  const selected = useMemo(() => {
    if (progress) return { review: progress.review, problem: "" };
    if (!owner || !order || !send || !receive)
      return { review: null, problem: "" };
    try {
      return {
        review: reviewRateOrder(network, owner, order, send, receive),
        problem: "",
      };
    } catch (err) {
      return { review: null, problem: message(err) };
    }
  }, [progress, order, send, receive, network, owner]);
  const review = selected.review;
  const historyOrderId = progress?.stage === "publish" ? progress.review.draft.order_id : null;
  const acknowledged = progress?.stage === "publish" && progress.acknowledged;
  useEffect(() => {
    if (owner && historyOrderId) void client.invalidateQueries({ queryKey: historyQueryKey("set-rate", network, owner) });
  }, [owner, network, historyOrderId, acknowledged, status?.status, status?.filled_base_amount, status?.settled, status?.failed, cancelRequested, client]);
  const getBearer = useRef(session.getAccessToken);
  getBearer.current = session.getAccessToken;

  useEffect(() => {
    lockCallback.current?.(busy || !!progress);
    return () => lockCallback.current?.(false);
  }, [busy, progress]);
  useEffect(() => () => action.current?.abort(), [owner, network]);
  useEffect(() => {
    if (!review || !owner || hasWalletAccess === false) {
      setStep(null);
      setStatus(null);
      setError("");
      setNotFound(false);
      setLoading(false);
      return;
    }
    let current = true;
    const controller = new AbortController();
    setLoading(true);
    setError("");
    setNotFound(false);
    setStep(null);
    async function refresh() {
      if (!owner || !review) return;
      const bearer = await getBearer.current?.();
      if (!bearer) throw new Error("Log in to continue with this wallet.");
      const access = { network, owner, bearer, signal: controller.signal };
      if (progress?.stage === "publish") {
        try {
          const latest = await readRateStatus(access, review);
          if (current) setStatus(latest);
          return;
        } catch (err) {
          if (
            !(err instanceof Error) ||
            !("missingOrder" in err) ||
            !err.missingOrder
          )
            throw err;
          if (current) {
            setStatus(null);
            setNotFound(true);
          }
        }
      } else if (current) setStatus(null);
      const next = await planRateStep(access, review, progress);
      if (current) setStep(next);
    }
    refresh()
      .catch((err) => {
        if (current) setError(message(err));
      })
      .finally(() => {
        if (current) setLoading(false);
      });
    return () => {
      current = false;
      controller.abort();
    };
  }, [review, owner, network, progress, sequence, hasWalletAccess]);

  const monitor = Boolean(
    progress && hasWalletAccess !== false &&
      !busy &&
      !loading &&
      !error &&
      (step?.kind === "waiting" ||
        (progress.stage === "publish" &&
          (!status ||
            status.pending ||
            (status.status === "settled" && !status.settled) ||
            ["pending", "matched", "checking-settlement"].includes(status.status)))),
  );
  useEffect(() => {
    if (!monitor) return;
    const timer = setTimeout(() => setSequence((n) => n + 1), 15000);
    return () => clearTimeout(timer);
  }, [monitor, sequence]);

  function save(value: RateProgress | null) {
    if (!owner || action.current?.signal.aborted)
      throw new Error("The selected wallet changed.");
    storeRateProgress(network, owner, value);
    progressRef.current = value;
    setProgress(value);
  }
  const publishWithoutBalanceRead = !progress && (hasWalletAccess === false || !!error);
  async function act(cancel = false) {
    if (!review || !owner || action.current || (!cancel && !step && !publishWithoutBalanceRead)) return;
    const controller = new AbortController();
    action.current = controller;
    setBusy(true);
    setActionError("");
    try {
      const [bearer, wallet] = await Promise.all([
        session.getAccessToken?.(),
        session.getWalletProvider?.(widgetNetworkConfig[network].chainId, controller.signal),
      ]);
      if (!bearer || !wallet)
        throw new Error("Reconnect the wallet to continue.");
      const access = { network, owner, bearer, signal: controller.signal };
      if (cancel) {
        await cancelRateOrder(access, wallet, review);
        setCancelRequested(true);
      } else if (publishWithoutBalanceRead) {
        await publishRateOrder(access, wallet, review, null, save);
      } else if (step) {
        // A timeout after placement leaves the original ID pinned. Check again before re-signing it.
        if (progressRef.current?.stage === "publish") {
          try {
            await readRateStatus(access, review);
            return;
          } catch (err) {
            if (
              !(err instanceof Error) ||
              !("missingOrder" in err) ||
              !err.missingOrder
            )
              throw err;
          }
        }
        await performRateStep(
          access,
          wallet,
          review,
          progressRef.current,
          step,
          save,
          (details) =>
            new Promise<boolean>((resolve) => {
              const abort = () => resolve(false);
              if (controller.signal.aborted) {
                resolve(false);
                return;
              }
              controller.signal.addEventListener("abort", abort, {
                once: true,
              });
              setFunding({
                ...details,
                decide(value) {
                  controller.signal.removeEventListener("abort", abort);
                  setFunding(null);
                  resolve(value);
                },
              });
            }),
        );
      }
      await client.invalidateQueries({
        queryKey: ["widget-balances", network, owner.toLowerCase()],
        exact: true,
      });
    } catch (err) {
      if (!controller.signal.aborted) {
        if (cancel && err instanceof Error && "retryAt" in err && typeof err.retryAt === "number") setCancelRetryAt(err.retryAt);
        setActionError(message(err));
      }
    } finally {
      if (!controller.signal.aborted) {
        setBusy(false);
        setSequence((n) => n + 1);
      }
      if (action.current === controller) action.current = null;
    }
  }
  function reset() {
    if (!owner || busy || action.current) return;
    try {
      if (progress?.stage === "publish" && (status || progress.acknowledged))
        setRecent(rememberRateOrder(network, owner, progress.review));
      storeRateProgress(network, owner, null);
      progressRef.current = null;
      setProgress(null);
      setError("");
      setActionError("");
      setStatus(null);
      setStep(null);
      setConfirmClose(false);
      setCancelRequested(false);
      setCancelRetryAt(0);
      onReset?.();
    } catch (err) {
      setActionError(message(err));
    }
  }
  if (!review && !selected.problem) {
    if (!owner || !recent.length) return null;
    return (
      <details className="si-widget-output">
        <summary>Manage an order from this tab</summary>
        {recent.map((r) => (
          <button
            key={r.draft.order_id}
            type="button"
            className="si-button"
            onClick={() => {
              const saved = { stage: "publish" as const, review: r, acknowledged: true as const };
              setCancelRequested(false);
              storeRateProgress(network, owner, saved);
              progressRef.current = saved;
              setProgress(saved);
            }}
          >
            {displayRateUnits(BigInt(r.spend), r.send)} →{" "}
            {displayRateUnits(BigInt(r.target), r.receive)} ·{" "}
            {r.draft.order_id.slice(0, 8)}
          </button>
        ))}
      </details>
    );
  }
  const canAct =
    step?.kind === "reset" ||
    step?.kind === "approve" ||
    step?.kind === "deposit" ||
    step?.kind === "permit-deposit" ||
    step?.kind === "publish";
  // Once a publish may have reached Sera, never fund it again. Retry that same ID only if the vault is still sufficient.
  const sameOrderRetry =
    !progress ||
    progress.stage !== "publish" ||
    (notFound && step?.kind === "publish");
  const terminalOrder =
    status &&
    ["settled", "cancelled", "expired", "failed"].includes(status.status) &&
    status.pending === 0;
  const fundingRecorded = progress && progress.stage !== "publish";
  return (
    <div className="si-widget-output" aria-live="polite">
      {selected.problem && (
        <>
          <p role="alert">{selected.problem}</p>
          <button type="button" className="si-button" onClick={onReset}>
            Edit order
          </button>
        </>
      )}
      {review && (
        <>
          {loading && !status && (
            <div
              className="si-skeleton"
              role="status"
              aria-label="Checking order and vault"
              style={{ height: 20 }}
            />
          )}
          {progress?.stage === "publish" && (
            <p>
              Order ID <code>{review.draft.order_id}</code>
            </p>
          )}
          {progress && !order && (
            <p>
              Send {displayRateUnits(BigInt(review.spend), review.send)} for{" "}
              {displayRateUnits(BigInt(review.target), review.receive)}.
            </p>
          )}
          {(hasWalletAccess === false || publishWithoutBalanceRead) && (
            <>
              {progress?.stage === "publish" && <strong>{cancelRequested ? "Cancellation requested" : progress.acknowledged ? "Order submitted" : "Checking signed order"}</strong>}
              <p>{!progress
                ? "If your Sera vault already holds the amount shown, you can sign this order now. Sera checks the available funds when you place it."
                : progress.stage === "publish"
                  ? "Enable wallet access to see whether this order is open, filled or canceled."
                  : "Enable wallet access to check the funding transaction before continuing."}</p>
              {publishWithoutBalanceRead && (
                <button type="button" className="si-button si-primary" disabled={busy || enablingAccess}
                  onClick={() => void act()}>{busy ? "Waiting for wallet or Sera…" : buttons.publish}</button>
              )}
              {hasWalletAccess === false && onEnableAccess && (
                <button type="button" className="si-button" disabled={busy || enablingAccess} onClick={onEnableAccess}>
                  {enablingAccess ? "Opening wallet…" : progress ? "Enable status tracking" : "Check vault balance and funding options"}
                </button>
              )}
            </>
          )}
          {status && (
            <>
              <strong>{orderTitle(status)}</strong>
              <p>
                {status.filled_base_amount} filled · {status.remaining_amount}{" "}
                remaining (
                {review.draft.side === "ask"
                  ? review.send.symbol
                  : review.receive.symbol}
                )
              </p>
              <p>
                {status.settled} settled {status.settled === 1 ? "fill" : "fills"} · {status.pending} settling ·{" "}
                {status.failed} failed
              </p>
            </>
          )}
          {notFound && (
            <p>
              Sera has not reported this order yet. Any retry uses the same
              order ID.
            </p>
          )}
          {step && step.shortfall > 0n && (
            <p>
              Available in vault:{" "}
              {displayRateUnits(step.available, review.send)}. Deposit needed:{" "}
              {displayRateUnits(step.shortfall, review.send)}.
            </p>
          )}
          {step?.kind === "reset" && (
            <p>
              This token requires its existing vault allowance to be reset to
              zero before the new amount can be approved. Each transaction uses
              network gas.
            </p>
          )}
          {step?.kind === "approve" && (
            <p>
              Approve the exact deposit amount for the vault. Your wallet pays
              network gas.
            </p>
          )}
          {step?.kind === "permit-deposit" && (
            <p>
              Sign the token permit, then review the deposit transaction and its
              network gas fee.
            </p>
          )}
          {step?.kind === "deposit" && (
            <p>
              Review the deposit transaction and network gas fee in your wallet.
            </p>
          )}
          {step?.kind === "publish" && (
            <p>
              Your vault covers this order. The rate expires{" "}
              {new Date(review.draft.expiration * 1000).toLocaleString()}.
            </p>
          )}
          {step?.kind === "waiting" && (
            <p>
              Waiting for Sera to reflect the signed{" "}
              {progress?.stage === "deposit" ? "deposit" : "allowance"}. Refresh
              to check again.
            </p>
          )}
          {step?.kind === "insufficient" && (
            <p>Your spending wallet cannot cover this deposit.</p>
          )}
          {step?.kind === "expired" && (
            <p>This order preview has expired. Review a new rate.</p>
          )}
          {fundingRecorded && progress.hash && (
            <p>
              Funding transaction <code>{progress.hash}</code>
            </p>
          )}
          {error && <p role="alert">{error}</p>}
          {actionError && <p role="alert">{actionError}</p>}
          {funding && (
            <div>
              <strong>
                Review{" "}
                {funding.kind === "reset"
                  ? "allowance reset"
                  : funding.kind === "approve"
                    ? "token approval"
                    : "vault deposit"}
              </strong>
              <p>
                {funding.amount} · {widgetNetworkConfig[network].name}
              </p>
              <p>
                Vault <code>{funding.spender}</code>
              </p>
              <p>
                Transaction target <code>{funding.transaction.to}</code>
              </p>
              <p>
                Maximum network fee{" "}
                {formatEther(
                  BigInt(funding.transaction.gas) *
                    BigInt(funding.transaction.maxFeePerGas),
                )}{" "}
                ETH
              </p>
              <button
                type="button"
                className="si-button si-primary"
                onClick={() => funding.decide(true)}
              >
                Sign and send{" "}
                {funding.kind === "reset"
                  ? "allowance reset"
                  : funding.kind === "approve"
                    ? "approval"
                    : "deposit"}
              </button>
              <button
                type="button"
                className="si-button"
                onClick={() => funding.decide(false)}
              >
                Back
              </button>
            </div>
          )}
          {step && canAct && sameOrderRetry && !funding && (
            <button
              type="button"
              className="si-button si-primary"
              disabled={busy || loading}
              onClick={() => void act()}
            >
              {busy
                ? "Waiting for wallet or Sera…"
                : buttons[step.kind as keyof typeof buttons]}
            </button>
          )}
          {cancelRequested && status?.status === "pending" && <p>Cancellation requested. Checking the remaining order.</p>}
          {((status?.status === "pending" && /[1-9]/.test(status.remaining_amount)) ||
            (hasWalletAccess === false && progress?.stage === "publish" && progress.acknowledged)) && (
            <button
              type="button"
              className="si-button"
              disabled={busy || loading || cancelRequested || cancelRetryAt > Date.now()}
              onClick={() => void act(true)}
            >
              {cancelRetryAt > Date.now() ? "Waiting to retry cancellation" : "Cancel remaining order"}
            </button>
          )}
          {hasWalletAccess !== false && (progress || error) && (
            <button
              type="button"
              className="si-button"
              disabled={busy || loading}
              onClick={() => setSequence((n) => n + 1)}
            >
              Refresh status
            </button>
          )}
          {fundingRecorded && step?.kind !== "expired" && (
            <>
              {confirmClose ? (
                <>
                  <p>
                    Check the transaction in your wallet before starting another
                    deposit. It may still settle.
                  </p>
                  <button
                    type="button"
                    className="si-button"
                    disabled={busy}
                    onClick={reset}
                  >
                    Close this funding attempt
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="si-button"
                  disabled={busy}
                  onClick={() => setConfirmClose(true)}
                >
                  Stop tracking funding
                </button>
              )}
            </>
          )}
          {(terminalOrder ||
            (hasWalletAccess === false && progress?.stage === "publish" && progress.acknowledged) ||
            status?.status === "pending" ||
            status?.status === "matched" ||
            status?.status === "checking-settlement" ||
            step?.kind === "expired" ||
            !progress) && (
            <button
              type="button"
              className="si-button"
              disabled={busy}
              onClick={reset}
            >
              {progress ? "Close order review" : "Edit order"}
            </button>
          )}
        </>
      )}
    </div>
  );
}
