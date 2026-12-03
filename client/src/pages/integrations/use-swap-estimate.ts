import { useEffect, useState } from "react";
import { formatUnits } from "viem";
import type { WidgetNetwork } from "@shared/integration-widget";
import { getWidgetQuote, widgetAmount, type WidgetToken } from "./widget-api";

type Quote = Awaited<ReturnType<typeof getWidgetQuote>>;
type Estimate =
  | { status: "idle" | "loading" }
  | { status: "invalid" | "error"; message: string }
  | { status: "ready"; quote: Quote };

export function swapAmount(value: string, token: WidgetToken) {
  const decimal = value.trim().replace(/^\.(?=\d)/, "0.").replace(/^(\d+)\.$/, "$1");
  const { raw } = widgetAmount(decimal, token.decimals);
  const minimum = BigInt(token.min_trade_amount_raw);
  if (raw < minimum)
    throw new Error(`The minimum is ${formatUnits(minimum, token.decimals)} ${token.symbol}.`);
  return raw;
}

export function useSwapEstimate(
  network: WidgetNetwork, first: WidgetToken, second: WidgetToken, amount: string, enabled: boolean,
) {
  const [attempt, setAttempt] = useState(0);
  const [snapshot, setSnapshot] = useState<{ key: string; estimate: Estimate } | null>(null);
  let raw: bigint | undefined;
  let issue: string | undefined;
  if (enabled && first.address === second.address) {
    issue = "Choose two different tokens.";
  } else if (enabled && amount.trim() && amount.trim() !== ".") {
    try {
      raw = swapAmount(amount, first);
    } catch (error) {
      issue = error instanceof Error ? error.message : "Enter a valid amount.";
    }
  }
  const key = [network, first.address, first.decimals, second.address, second.decimals, raw, attempt].join(":");

  useEffect(() => {
    if (raw === undefined) return;
    const units = raw;
    const controller = new AbortController();
    let expiresAt = 0;
    let timer: ReturnType<typeof setTimeout>;
    let waitingForVisibility = false;
    async function load() {
      setSnapshot({ key, estimate: { status: "loading" } });
      expiresAt = 0;
      if (document.hidden) {
        waitingForVisibility = true;
        return;
      }
      waitingForVisibility = false;
      try {
        const quote = await getWidgetQuote(network, null, undefined, first, second, units, controller.signal);
        if (controller.signal.aborted) return;
        const lifetime = quote.expiresAt - Date.now();
        if (lifetime <= 0) throw new Error("The quote expired before it arrived. Try again.");
        expiresAt = quote.expiresAt;
        setSnapshot({ key, estimate: { status: "ready", quote } });
        timer = setTimeout(load, lifetime);
      } catch (error) {
        if (controller.signal.aborted) return;
        const message = error instanceof Error && error.name === "Error"
          ? error.message : "The swap quote is unavailable. Try again.";
        setSnapshot({ key, estimate: { status: "error", message } });
      }
    }
    function onVisibility() {
      if (!document.hidden && (waitingForVisibility || (expiresAt > 0 && expiresAt <= Date.now()))) {
        clearTimeout(timer);
        void load();
      }
    }
    document.addEventListener("visibilitychange", onVisibility);
    timer = setTimeout(load, 300);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
      controller.abort();
    };
  }, [key, raw, network, first, second]);

  let estimate: Estimate = { status: "idle" };
  if (issue) estimate = { status: "invalid", message: issue };
  else if (raw !== undefined) {
    estimate = snapshot?.key === key ? snapshot.estimate : { status: "loading" };
    if (estimate.status === "ready" && estimate.quote.expiresAt <= Date.now()) estimate = { status: "loading" };
  }
  return { estimate, retry: () => setAttempt(value => value + 1) };
}
