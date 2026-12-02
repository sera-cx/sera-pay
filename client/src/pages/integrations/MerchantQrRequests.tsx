import { useEffect, useState } from "react";
import { Link } from "wouter";
import { useQuery } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight, RefreshCw } from "lucide-react";
import type { WidgetNetwork } from "@shared/integration-widget";
import {
  getQrRequests,
  qrRequestStatus,
  type MerchantQrScope,
  type QrRequest,
} from "./merchant-qr-api";
import {
  merchantQrRequestPath,
  qrRequestLabel,
  qrRequestsKey,
} from "./qr-request-path";
import { useDemoNavigation } from "./DemoNavigation";
import { useWidgetSession } from "./WidgetSession";
import { HistoryDate } from "./TransactionHistory";
import { widgetNetworkConfig } from "./widget-api";

const statuses = {
  open: ["Open", "success"],
  expired: ["Expired", "neutral"],
  processing: ["Processing", "pending"],
  paid: ["Paid", "success"],
  canceled: ["Canceled", "neutral"],
} as const;

export function QrStatus({ request }: { request: QrRequest }) {
  const [label, tone] = statuses[qrRequestStatus(request)];
  return (
    <span className={`si-history-status si-history-${tone}`}>{label}</span>
  );
}

export function QrPager({
  pages,
  next,
  disabled,
  label,
}: {
  pages: ReturnType<typeof useQrPages>;
  next?: number | null;
  disabled: boolean;
  label: string;
}) {
  const { offset, older, newer } = pages;
  if (!offset && next == null) return null;
  return (
    <nav className="si-history-pager" aria-label={label}>
      <button type="button" disabled={!offset || disabled} onClick={newer}>
        <ChevronLeft size={15} /> Newer
      </button>
      <button
        type="button"
        disabled={next == null || disabled}
        onClick={() => next != null && older(next)}
      >
        Older <ChevronRight size={15} />
      </button>
    </nav>
  );
}

export function useQrPages() {
  const [pages, setPages] = useState([0]);
  return {
    offset: pages[pages.length - 1],
    older: (next: number) => setPages((prev) => [...prev, next]),
    newer: () =>
      setPages((prev) => (prev.length > 1 ? prev.slice(0, -1) : prev)),
  };
}

export function QrRefresh({
  refresh,
  busy,
}: {
  refresh: () => void;
  busy: boolean;
}) {
  return (
    <button
      type="button"
      aria-label="Refresh QR requests"
      title="Refresh QR requests"
      onClick={refresh}
      disabled={busy}
    >
      <RefreshCw size={15} aria-hidden="true" />
    </button>
  );
}

function RequestList(scope: MerchantQrScope) {
  const demo = useDemoNavigation();
  const pages = useQrPages();
  const { offset } = pages;
  const query = useQuery({
    queryKey: [...qrRequestsKey(scope.network, scope.owner), "list", offset],
    queryFn: ({ signal }) => getQrRequests(scope, offset, signal),
    staleTime: 10_000,
    retry: false,
    refetchInterval: offset ? false : 30_000,
  });
  useEffect(() => {
    if (window.location.hash === "#qr-requests")
      document
        .getElementById("qr-requests")
        ?.scrollIntoView({ block: "start" });
  }, []);
  const rows = query.data?.requests;
  return (
    <section
      className="si-history si-qr-requests"
      id="qr-requests"
      aria-labelledby="qr-requests-title"
    >
      <header className="si-history-heading">
        <div>
          <h2 id="qr-requests-title">Generated QR requests</h2>
          <p>
            Open a request to see its payment link and customer transactions.
          </p>
        </div>
        <div className="si-history-actions">
          <QrRefresh
            refresh={() => void query.refetch()}
            busy={query.isFetching}
          />
        </div>
      </header>
      <div className="si-history-card">
        <table aria-labelledby="qr-requests-title" aria-busy={query.isPending}>
          <thead>
            <tr>
              <th scope="col" className="si-history-date">
                Created
              </th>
              <th scope="col">QR request</th>
              <th scope="col">I receive</th>
              <th scope="col">Status</th>
            </tr>
          </thead>
          <tbody>
            {query.isPending ? (
              [0, 1, 2].map((i) => (
                <tr key={i} aria-hidden="true">
                  {["date", "request", "amount", "status"].map((cell) => (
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
            ) : query.isError || !rows?.length ? (
              <tr>
                <td colSpan={4} className="si-history-message">
                  {query.isError ? (
                    <>
                      <p role="status">
                        {query.error instanceof Error &&
                        query.error.name === "Error"
                          ? query.error.message
                          : "Couldn’t load your QR requests."}
                      </p>
                      <button
                        className="si-button"
                        type="button"
                        onClick={() => void query.refetch()}
                      >
                        Try again
                      </button>
                    </>
                  ) : (
                    <p>
                      {offset
                        ? "No more QR requests on this page."
                        : `No QR requests on ${widgetNetworkConfig[scope.network].name} yet.`}
                    </p>
                  )}
                </td>
              </tr>
            ) : (
              rows.map((row) => (
                <tr key={row.id} className="si-qr-request-row">
                  <td className="si-history-date">
                    <HistoryDate at={row.createdAt} />
                  </td>
                  <td>
                    <Link
                      className="si-qr-title-link"
                      href={demo.href(merchantQrRequestPath(row.id, scope.network))}
                    >
                      {row.reference || qrRequestLabel(row.id)}{" "}
                      <ChevronRight size={13} aria-hidden="true" />
                    </Link>
                    <small>
                      {row.reference ? qrRequestLabel(row.id) + " · " : ""}
                      {row.singleUse ? "Single-use" : "Reusable"}
                    </small>
                    <span className="si-history-mobile-date">
                      <HistoryDate at={row.createdAt} />
                    </span>
                  </td>
                  <td>
                    <strong>
                      {row.amount
                        ? row.amount + " " + row.receiveCoin
                        : row.receiveCoin}
                    </strong>
                    {!row.amount && <small>Open amount</small>}
                  </td>
                  <td>
                    <QrStatus request={row} />
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
        <QrPager
          pages={pages}
          next={query.data?.nextOffset}
          disabled={query.isFetching}
          label="QR request pages"
        />
      </div>
    </section>
  );
}

export function MerchantQrRequests({ network }: { network: WidgetNetwork }) {
  const session = useWidgetSession();
  const owner = session.walletAddress?.toLowerCase();
  if (
    !session.ready ||
    !session.authenticated ||
    !owner ||
    !session.getAccessToken
  )
    return null;
  return (
    <RequestList
      key={network + owner}
      network={network}
      owner={owner}
      getAccessToken={session.getAccessToken}
    />
  );
}
