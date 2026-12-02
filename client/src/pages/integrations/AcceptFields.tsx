import { useQuery } from "@tanstack/react-query";
import { ChevronDown } from "lucide-react";
import {
  expiryChoices,
  expiryLabels,
  type LinkExpiry,
} from "@/lib/payment-link-expiry";
import { getCurrencyRate } from "@/pages/integrations/checkout/currencyCalculator";
import type { WidgetNetwork } from "@shared/integration-widget";
import { widgetNetworkConfig, type WidgetToken } from "./widget-api";

export function usePaymentRate(
  network: WidgetNetwork,
  receive: WidgetToken,
  pay: WidgetToken | undefined,
  enteredAmount: string,
) {
  return useQuery({
    queryKey: ["accept-payment-rate", network, receive.address, pay?.address],
    enabled: !!pay && pay.address !== receive.address && Number(enteredAmount) > 0,
    queryFn: () =>
      getCurrencyRate(
        receive.symbol,
        pay!.symbol,
        widgetNetworkConfig[network].chainId,
      ),
    staleTime: 30_000,
    retry: false,
  });
}

export function convertedAmount(
  input: string,
  multiplier: number,
  decimals: number,
) {
  if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(input)) return "";
  const value = Number(input) * multiplier;
  if (!Number.isFinite(value) || value <= 0 || value > Number.MAX_SAFE_INTEGER)
    return "";
  const [whole, fraction] = value.toFixed(Math.min(6, decimals)).split(".");
  const trimmed = fraction?.replace(/0+$/, "");
  const result = trimmed ? whole + "." + trimmed : whole;
  return result === "0" ? "" : result;
}

export function AcceptLinkOptions({
  expiry,
  singleUse,
  reference,
  advanced,
  onAdvanced,
  onExpiry,
  onSingleUse,
  onReference,
}: {
  expiry: LinkExpiry;
  singleUse: boolean;
  reference: string;
  advanced: boolean;
  onAdvanced: (open: boolean) => void;
  onExpiry: (choice: LinkExpiry) => void;
  onSingleUse: (value: boolean) => void;
  onReference: (value: string) => void;
}) {
  return (
    <details className="si-link-options" open={advanced}>
      <summary onClick={(event) => { event.preventDefault(); onAdvanced(!advanced); }}>
        <ChevronDown size={14} aria-hidden="true" /> Advanced options
        <span>
          {expiryLabels[expiry]} · {singleUse ? "Single-use" : "Reusable"}
        </span>
      </summary>
      <div className="si-link-options-body">
        <label className="si-widget-field">
          <span className="si-field-label">Reference (optional)</span>
          <input
            value={reference}
            onChange={(e) => onReference(e.target.value.replace(/[\u0000-\u001f\u007f]/g, ""))}
            placeholder="INV-1042"
            aria-describedby="accept-reference-hint"
            maxLength={64}
          />
          <small id="accept-reference-hint">Anyone with this URL can see the reference.</small>
        </label>
        <fieldset className="si-link-expiry">
          <legend className="si-field-label">Link expiry</legend>
          {expiryChoices.map((choice) => (
            <button
              key={choice}
              type="button"
              aria-pressed={choice === expiry}
              onClick={() => onExpiry(choice)}
            >
              {expiryLabels[choice]}
            </button>
          ))}
        </fieldset>
        <div className="si-link-use">
          <div>
            <label htmlFor="accept-single-use">Single-use link</label>
            <p id="accept-single-use-help">
              Closes after one successful payment.
            </p>
          </div>
          <button
            id="accept-single-use"
            type="button"
            role="switch"
            aria-label="Single-use link"
            aria-describedby="accept-single-use-help"
            aria-checked={singleUse}
            onClick={() => onSingleUse(!singleUse)}
          >
            <span />
          </button>
        </div>
      </div>
    </details>
  );
}
