import type { ReactNode } from "react";
import { formatUnits } from "viem";
import type { WidgetToken } from "./widget-api";
import type { useWidgetBalances } from "./widget-balances";

export type TokenBalances = ReturnType<typeof useWidgetBalances>;

export function BalanceAmount({
  token,
  raw,
  status,
  label,
}: {
  token: Pick<WidgetToken, "symbol" | "decimals">;
  raw: bigint | undefined;
  status: TokenBalances["status"];
  label: string;
}) {
  if (status === "guest") return null;
  if (status === "loading" && raw === undefined)
    return (
      <span
        className="si-skeleton si-balance-loading inline-block h-2 w-12 animate-pulse rounded bg-slate-200"
        role="status"
        aria-label={`Loading ${label.toLowerCase()}`}
      />
    );
  if (raw === undefined || status === "unavailable") {
    const message =
      label === "Available in vault"
        ? "Vault balance unavailable"
        : "Wallet balance unavailable";
    return (
      <span aria-label={message} title={message}>
        —
      </span>
    );
  }

  const exact = formatUnits(raw, token.decimals);
  const [whole, fraction = ""] = exact.split(".");
  const places = fraction.slice(0, 6).replace(/0+$/, "");
  const grouped = BigInt(whole).toLocaleString("en-US");
  const amount =
    raw > 0n && whole === "0" && !places
      ? "<0.000001"
      : places
        ? `${grouped}.${places}`
        : grouped;
  return (
    <span
      title={`${label}: ${exact} ${token.symbol}`}
      aria-label={`${label}: ${exact} ${token.symbol}`}
    >
      {amount}
    </span>
  );
}

export function TokenFieldLabel({
  children,
  htmlFor,
  token,
  holdings,
  showVault = false,
}: {
  children: ReactNode;
  htmlFor: string;
  token?: WidgetToken | null;
  holdings: TokenBalances;
  showVault?: boolean;
}) {
  return (
    <div className="si-token-field-heading">
      <label className="si-field-label" htmlFor={htmlFor}>
        {children}
      </label>
      {token && holdings.owner &&
        holdings.status !== "guest" &&
        holdings.status !== "credential-required" && (
          <div className="si-selected-balances">
            <span>
              Your wallet{" "}
              <strong>
                <BalanceAmount
                  token={token}
                  raw={holdings.balances.get(token.address)}
                  status={holdings.status}
                  label="Wallet balance"
                />
              </strong>
            </span>
            {showVault && (
              <span>
                Available in vault{" "}
                <strong>
                  <BalanceAmount
                    token={token}
                    raw={holdings.vaultBalances.get(token.address)}
                    status={holdings.vaultStatus}
                    label="Available in vault"
                  />
                </strong>
              </span>
            )}
          </div>
        )}
    </div>
  );
}
