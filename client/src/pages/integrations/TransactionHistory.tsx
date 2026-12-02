import { useEffect, useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  RefreshCw,
} from "lucide-react";
import { useDemoNavigation } from "./DemoNavigation";
import { Link } from "wouter";
import { merchantQrRequestPath, qrRequestLabel } from "./qr-request-path";
import {
  widgetGuidePath,
  type WidgetFlow,
  type WidgetNetwork,
} from "@shared/integration-widget";
import { transactionExplorerUrl } from "@/lib/dashboard-utils";
import {
  loadOrderHistory,
  OrderHistoryWalletAccessRequired,
} from "./order-history";
import { loadPaymentHistory, transferHistoryPrefix } from "./payment-history";
import {
  HistoryReadError,
  historyQueryKey,
  type HistoryRow,
} from "./transaction-history-types";
import { useWidgetSession } from "./WidgetSession";
import { widgetNetworkConfig } from "./widget-api";
import { useWidgetBalances } from "./widget-balances";
import { widgetTokenQuery } from "./widget-data";

const labels = {
  swap: {
    heading: "Swap history",
    noun: "swaps",
    column: "Token pair",
    empty: "No swaps yet",
    description: "Swaps placed by this wallet.",
  },
  transfer: {
    heading: "Transfer history",
    noun: "transfers",
    column: "Recipient",
    empty: "No transfers recorded here yet",
    description:
      "Transfers signed in this browser. Submitted means Sera acknowledged the broadcast.",
  },
  "set-rate": {
    heading: "Order history",
    noun: "orders",
    column: "Order",
    empty: "No limit orders yet",
    description:
      "Limit orders placed by this wallet, including open orders and fills.",
  },
  accept: {
    heading: "Payment history",
    noun: "payments",
    column: "Payment",
    empty: "No payment attempts yet",
    description:
      "Payments for your links. Receipts appear after payment is verified.",
  },
} as const;
const dateFormat = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  year: "numeric",
});
const timeFormat = new Intl.DateTimeFormat(undefined, {
  hour: "numeric",
  minute: "2-digit",
});
type Scope = { flow: WidgetFlow; network: WidgetNetwork };
type Page = { rows: HistoryRow[]; nextOffset: number | null };
type Load = (offset: number, signal: AbortSignal) => Promise<Page>;

export function HistoryDate({ at }: { at: string | null }) {
  if (!at || !Number.isFinite(Date.parse(at)))
    return <span aria-label="Date unavailable">—</span>;
  const date = new Date(at);
  return (
    <time dateTime={date.toISOString()} title={date.toLocaleString()}>
      {dateFormat.format(date)}
      <small>{timeFormat.format(date)}</small>
    </time>
  );
}

export function HistoryTable({
  flow,
  network,
  rows = [],
  message,
  loading,
  actions,
  footer,
  requestDetail = false,
}: Scope & {
  rows?: HistoryRow[];
  message?: ReactNode;
  loading?: boolean;
  actions?: ReactNode;
  footer?: ReactNode;
  requestDetail?: boolean;
}) {
  const copy = labels[flow];
  const demo = useDemoNavigation();
  return (
    <section className="si-history" aria-labelledby="history-title">
      <header className="si-history-heading">
        <div>
          <h2 id="history-title">{requestDetail ? "Payments for this request" : copy.heading}</h2>
          {!requestDetail && <p>{copy.description}</p>}
        </div>
        <div className="si-history-actions">
          {actions}
          <Link href={demo.href(widgetGuidePath(flow, network) + "#transactions")}>
            History guide
          </Link>
        </div>
      </header>
      <div className="si-history-card">
        <table aria-labelledby="history-title" aria-busy={loading || undefined}>
          <thead>
            <tr>
              <th scope="col" className="si-history-date">
                Date
              </th>
              <th scope="col">{requestDetail ? "Customer wallet" : copy.column}</th>
              <th scope="col">Amount</th>
              <th scope="col">Status</th>
            </tr>
          </thead>
          <tbody>
            {loading ? (
              [0, 1, 2].map((i) => (
                <tr key={i} aria-hidden="true">
                  {["date", "title", "amount", "status"].map((cell) => (
                    <td
                      key={cell}
                      className={
                        cell === "date" ? "si-history-date" : undefined
                      }
                    >
                      <span className="si-skeleton si-history-skeleton" />
                    </td>
                  ))}
                </tr>
              ))
            ) : message ? (
              <tr>
                <td colSpan={4} className="si-history-message">
                  {message}
                </td>
              </tr>
            ) : (
              rows.map((row) => {
                const hashUrl = transactionExplorerUrl(
                  widgetNetworkConfig[network].chainId,
                  row.txHash,
                );
                return (
                  <tr key={row.id}>
                    <td className="si-history-date">
                      <HistoryDate at={row.at} />
                    </td>
                    <td>
                      {row.detail && /^0x[0-9a-f]{40}$/i.test(row.detail) ? (
                        <details className="si-history-address">
                          <summary title={row.detail}>
                            {requestDetail ? row.detail.slice(0, 6) + "…" + row.detail.slice(-4) : row.title}{" "}
                            <ChevronDown size={12} aria-hidden="true" />
                          </summary>
                          <small>{row.detail}</small>
                        </details>
                      ) : (
                        <>
                          <strong>{requestDetail ? "Wallet unavailable" : row.title}</strong>
                          {row.detail && <small>{row.detail}</small>}
                        </>
                      )}
                      {flow === "accept" && !requestDetail && (row.qrRequestId
                        ? <Link className="si-history-detail" href={demo.href(merchantQrRequestPath(row.qrRequestId, network))}>{qrRequestLabel(row.qrRequestId)}</Link>
                        : <small>No linked QR request</small>)}
                      <span className="si-history-mobile-date">
                        <HistoryDate at={row.at} />
                      </span>
                    </td>
                    <td>
                      <strong>{row.amount}</strong>
                      {row.amountDetail && <small>{row.amountDetail}</small>}
                      {row.terms?.length ? (
                        <details className="si-history-terms">
                          <summary>Details</summary>
                          {row.terms.map((term) => (
                            <small key={term}>{term}</small>
                          ))}
                        </details>
                      ) : null}
                    </td>
                    <td>
                      <span
                        className={`si-history-status si-history-${row.tone}`}
                      >
                        {row.status}
                      </span>
                      {row.receiptId ? (
                        <a
                          className="si-history-detail"
                          href={`/wallet/receipt/${encodeURIComponent(row.receiptId)}`}
                        >
                          Receipt
                        </a>
                      ) : hashUrl ? (
                        <a
                          className="si-history-detail"
                          href={hashUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          title={
                            flow === "swap" || flow === "set-rate"
                              ? "Latest settlement transaction"
                              : "View transaction"
                          }
                        >
                          Transaction ↗
                        </a>
                      ) : null}
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
        {footer}
      </div>
    </section>
  );
}

function PagedHistory({
  flow,
  network,
  owner,
  load,
  enabled = true,
  access,
}: Scope & {
  owner: string;
  load: Load;
  enabled?: boolean;
  access?: ReturnType<typeof useWidgetBalances>;
}) {
  const [offsets, setOffsets] = useState([0]);
  const offset = offsets[offsets.length - 1];
  const client = useQueryClient();
  const query = useQuery({
    queryKey: [...historyQueryKey(flow, network, owner), offset],
    enabled: enabled && access?.hasWalletAccess !== false,
    queryFn: ({ signal }) => load(offset, signal),
    retry: false,
    staleTime: 10_000,
    refetchInterval: flow === "transfer" || offset > 0 ? false : 30_000,
  });
  useEffect(() => {
    if (flow !== "transfer") return;
    const prefix = transferHistoryPrefix(network, owner);
    const refresh = (event: StorageEvent) => {
      if (event.key === null || event.key.startsWith(prefix)) {
        void client.invalidateQueries({
          queryKey: historyQueryKey(flow, network, owner),
        });
      }
    };
    window.addEventListener("storage", refresh);
    return () => window.removeEventListener("storage", refresh);
  }, [client, flow, network, owner]);
  const needsAccess =
    access &&
    (access.hasWalletAccess === false ||
      query.error instanceof OrderHistoryWalletAccessRequired);
  const rows = query.data?.rows ?? [];
  let message: ReactNode;
  if (needsAccess) {
    message = (
      <>
        <p>
          {access.keyLimitReached ? "Review wallet access keys above to enable order history." :
            "Sign a message to read this wallet’s orders on " + widgetNetworkConfig[network].name + "."}
        </p>
        {access.enableAccess ? (
          <button
            type="button"
            className="si-button"
            disabled={access.enabling}
            onClick={async () => {
              await access.enableAccess?.();
              void client.invalidateQueries({
                queryKey: historyQueryKey(flow, network, owner),
              });
            }}
          >
            {access.enabling ? "Waiting for wallet…" : "Enable wallet access"}
          </button>
        ) : !access.keyLimitReached && <p>Reconnect your wallet to continue.</p>}
        {access.setupError && <p role="alert">{access.setupError}</p>}
      </>
    );
  } else if (query.isError) {
    message = (
      <>
        <p role="status">
          {query.error instanceof HistoryReadError
            ? query.error.message
            : "History is temporarily unavailable."}
        </p>
        <button
          type="button"
          className="si-button"
          disabled={query.isFetching}
          onClick={() => void query.refetch()}
        >
          Try again
        </button>
      </>
    );
  } else if (!rows.length) {
    message = (
      <p>
        {offset ? "No more transactions on this page." : labels[flow].empty}
      </p>
    );
  }
  const nextOffset = query.data?.nextOffset;
  return (
    <HistoryTable
      flow={flow}
      network={network}
      rows={rows}
      message={message}
      loading={!needsAccess && (!enabled || query.isPending)}
      actions={
        !needsAccess && (
          <button
            type="button"
            aria-label="Refresh history"
            title="Refresh history"
            disabled={!enabled || query.isFetching}
            onClick={() => void query.refetch()}
          >
            <RefreshCw size={15} />
          </button>
        )
      }
      footer={
        !needsAccess &&
        (offset > 0 || nextOffset != null) && (
          <nav
            className="si-history-pager"
            aria-label="Transaction history pages"
          >
            <button
              type="button"
              disabled={offsets.length === 1 || query.isFetching}
              onClick={() => setOffsets((pages) => pages.slice(0, -1))}
            >
              <ChevronLeft size={15} /> Newer
            </button>
            <button
              type="button"
              disabled={query.isError || nextOffset == null || query.isFetching}
              onClick={() => {
                if (nextOffset != null && nextOffset > offset)
                  setOffsets((pages) => [...pages, nextOffset]);
              }}
            >
              Older <ChevronRight size={15} />
            </button>
          </nav>
        )
      }
    />
  );
}

type PrivateScope = Scope & {
  owner: string;
  getAccessToken: () => Promise<string | null>;
};

function OrderHistory({
  flow,
  network,
  owner,
  getAccessToken,
}: PrivateScope & { flow: "swap" | "set-rate" }) {
  const access = useWidgetBalances(network);
  const registry = useQuery(widgetTokenQuery(network));
  return (
    <PagedHistory
      flow={flow}
      network={network}
      owner={owner}
      access={access}
      enabled={!registry.isPending}
      load={(offset, signal) =>
        loadOrderHistory({
          flow,
          network,
          owner,
          getAccessToken,
          offset,
          signal,
          tokens: registry.data,
        })
      }
    />
  );
}

export function TransactionHistory({ flow, network }: Scope) {
  const session = useWidgetSession();
  const owner = session.walletAddress?.toLowerCase();
  if (
    !session.ready ||
    !session.authenticated ||
    !owner ||
    !session.getAccessToken
  ) {
    return (
      <HistoryTable
        flow={flow}
        network={network}
        loading={!session.ready}
        message={
          session.authenticated ? (
            <p>Connect your wallet to view your history.</p>
          ) : (
            <>
              <p>
                Log in to see your {labels[flow].noun} on{" "}
                {widgetNetworkConfig[network].name}.
              </p>
              {session.login && (
                <button
                  type="button"
                  className="si-button"
                  onClick={() => session.login?.()}
                >
                  Log in to view history
                </button>
              )}
            </>
          )
        }
      />
    );
  }
  const { getAccessToken } = session;
  const key = `${flow}:${network}:${owner}`;
  if (flow === "swap" || flow === "set-rate") {
    return (
      <OrderHistory
        key={key}
        flow={flow}
        network={network}
        owner={owner}
        getAccessToken={getAccessToken}
      />
    );
  }
  return (
    <PagedHistory
      key={key}
      flow={flow}
      network={network}
      owner={owner}
      load={(offset, signal) =>
        loadPaymentHistory({
          flow,
          network,
          owner,
          getAccessToken,
          offset,
          signal,
        })
      }
    />
  );
}
