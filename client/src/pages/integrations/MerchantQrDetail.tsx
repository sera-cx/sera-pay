import { useDemoNavigation } from "./DemoNavigation";
import { useEffect, useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { ArrowLeft } from "lucide-react";
import { Link } from "wouter";
import { widgetDemoPath } from "@shared/integration-widget";
import { SERAPAY_LOGO_URL } from "@/components/SeraPayHeader";
import { CopyValue } from "./CopyValue";
import { IntegrationHeader } from "./DemoHeader";
import { MerchantPaymentQrCode } from "./MerchantPaymentQrCode";
import { QrPager, QrRefresh, QrStatus, useQrPages } from "./MerchantQrRequests";
import {
  getQrRequest,
  QrRequestUnavailable,
  qrRequestStatus,
  type MerchantQrScope,
} from "./merchant-qr-api";
import { qrRequestLabel, qrRequestsKey } from "./qr-request-path";
import { useMerchantBranding } from "./use-merchant-branding";
import { merchantPaymentRow } from "./payment-history";
import { HistoryTable } from "./TransactionHistory";
import { useWidgetSession } from "./WidgetSession";
import { useWidgetNetwork } from "./DemoNetwork";
import { widgetNetworkConfig } from "./widget-api";
import { DemoRouteNotice } from "./WidgetSkeleton";

function DetailLoading() {
  return (
    <div
      className="si-qr-detail-skeleton"
      role="status"
      aria-label="Loading QR request"
    >
      <i className="si-skeleton" />
      <i className="si-skeleton" />
    </div>
  );
}

function RequestDetails({ id, ...scope }: MerchantQrScope & { id: string }) {
  const pages = useQrPages();
  const { offset } = pages;
  const query = useQuery({
    queryKey: [
      ...qrRequestsKey(scope.network, scope.owner),
      "detail",
      id,
      offset,
    ],
    queryFn: ({ signal }) => getQrRequest(scope, id, offset, signal),
    placeholderData: keepPreviousData,
    staleTime: 5_000,
    refetchInterval: 30_000,
    retry: false,
  });
  const { profile } = useMerchantBranding();
  const request = query.data?.request;
  const [, updateTime] = useState(0);
  useEffect(() => {
    if (!request?.expiresAt || request.status !== "open") return;
    const left = Date.parse(request.expiresAt) - Date.now();
    if (left <= 0 || left > 2_147_483_647) return;
    const timer = window.setTimeout(
      () => updateTime((value) => value + 1),
      left,
    );
    return () => window.clearTimeout(timer);
  }, [request?.status, request?.expiresAt]);
  if (query.isPending) return <DetailLoading />;
  if (query.isError || !query.data) {
    const missing = query.error instanceof QrRequestUnavailable;
    return (
      <div className="si-qr-notice">
        <h1>
          {missing ? "QR request unavailable" : "Couldn’t load this QR request"}
        </h1>
        <p>
          {missing
            ? "Check the store wallet and network for this request."
            : "Check your connection and sign in with the store wallet."}
        </p>
        {!missing && (
          <button
            type="button"
            className="si-button"
            onClick={() => void query.refetch()}
          >
            Try again
          </button>
        )}
      </div>
    );
  }
  const { request: data, payments, nextOffset, checkoutUrl } = query.data;
  const status = qrRequestStatus(data);
  const canShare = status === "open";
  const terms = [
    ["Reference", data.reference || "Not provided"],
    [
      "I receive",
      data.amount
        ? data.amount + " " + data.receiveCoin
        : `${data.receiveCoin} · ${data.payCoin && data.payCoin !== data.receiveCoin ? "Amount quoted at checkout" : "Customer enters the amount"}`,
    ],
    [
      "Customer pays",
      data.payCoin
        ? data.payAmount
          ? `${data.payCoin === data.receiveCoin ? "" : "≈ "}${data.payAmount} ${data.payCoin}`
          : `${data.payCoin} suggested`
        : "Any coins",
    ],
    ["Use", data.singleUse ? "Single-use" : "Reusable"],
    ["Created", new Date(data.createdAt).toLocaleString()],
    [
      "Link expiry",
      data.expiresAt ? new Date(data.expiresAt).toLocaleString() : "No expiry",
    ],
    ["Network", widgetNetworkConfig[scope.network].name],
  ];
  const identifiers = [
    ["Request ID", data.id],
    ["Receiving wallet", data.receiverAddress],
  ];
  if (data.receiveToken) {
    identifiers.push(
      ["Receiving token contract", data.receiveToken.address],
      ["Receiving token decimals", String(data.receiveToken.decimals)],
    );
  }
  if (
    data.payToken &&
    data.payToken.address.toLowerCase() !==
      data.receiveToken?.address.toLowerCase()
  ) {
    identifiers.push(
      ["Payment token contract", data.payToken.address],
      ["Payment token decimals", String(data.payToken.decimals)],
    );
  }
  return (
    <>
      <header className="si-qr-detail-heading">
        <div>
          <h1>QR payment request</h1>
          <p>{qrRequestLabel(data.id)}</p>
        </div>
        <QrStatus request={data} />
      </header>
      <section
        className={"si-qr-detail-card" + (canShare ? " si-qr-shareable" : "")}
        aria-label="Request details"
      >
        <div>
          <dl className="si-widget-summary">
            {terms.map(([label, value]) => (
              <div key={label}>
                <dt>{label}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
          {data.items?.length ? (
            <section className="si-request-items" aria-label="Order items">
              <h2>Order items</h2>
              <ul>
                {data.items.map((item, index) => (
                  <li key={index}>
                    <span>
                      {item.quantity} × {item.name}
                    </span>
                    <small>
                      {item.unitPrice} {item.coin || data.receiveCoin} each
                    </small>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
          <details className="si-qr-id">
            <summary>Request ID and wallet details</summary>
            <dl>
              {identifiers.map(([label, value]) => (
                <div key={label}>
                  <dt>{label}</dt>
                  <dd>
                    <code>{value}</code>
                  </dd>
                </div>
              ))}
            </dl>
          </details>
        </div>
        {canShare ? (
          <div className="si-qr-sharing">
            <MerchantPaymentQrCode
              profile={profile.data}
              value={checkoutUrl}
              size={288}
              logoSrc={SERAPAY_LOGO_URL}
              downloadable
              title="Scan to open customer checkout"
            />
            <div className="si-actions">
              <CopyValue
                value={checkoutUrl}
                label="Copy payment link"
                primary
              />
              <a
                className="si-button"
                href={checkoutUrl}
                target="_blank"
                rel="noreferrer"
              >
                Open checkout
              </a>
            </div>
          </div>
        ) : (
          <p className="si-closed-qr" role="status">
            {status === "processing"
              ? "A customer has started checkout."
              : status === "paid"
                ? "This single-use request has been paid."
                : status === "expired"
                  ? "This payment link has expired."
                  : "This payment request was canceled."}
          </p>
        )}
      </section>
      <HistoryTable
        flow="accept"
        network={scope.network}
        requestDetail
        rows={payments.map(merchantPaymentRow)}
        loading={query.isPlaceholderData}
        message={
          !payments.length ? (
            <p>
              {offset
                ? "No more payments on this page."
                : "No payments for this request yet."}
            </p>
          ) : undefined
        }
        actions={
          <QrRefresh
            busy={query.isFetching}
            refresh={() => void query.refetch()}
          />
        }
        footer={
          <QrPager
            pages={pages}
            next={nextOffset}
            disabled={query.isFetching}
            label="Request transaction pages"
          />
        }
      />
    </>
  );
}

export default function MerchantQrDetail({ id }: { id: string }) {
  const session = useWidgetSession();
  const { network } = useWidgetNetwork();
  const demo = useDemoNavigation();
  const owner = session.walletAddress?.toLowerCase();
  return (
    <div className="si-page">
      <IntegrationHeader flow="accept" />
      <main className="si-demo-page si-qr-detail-page">
        {network ? (
          <>
            <Link
              className="si-qr-back"
              href={demo.allowed ? demo.href(widgetDemoPath("accept", network) + "#qr-requests") : "/transactions"}
            >
              <ArrowLeft size={15} /> {demo.allowed ? "Generated QR requests" : "Transactions"}
            </Link>
            {!session.ready ? (
              <DetailLoading />
            ) : session.authenticated && owner && session.getAccessToken ? (
              <RequestDetails
                key={network + owner + id}
                id={id}
                network={network}
                owner={owner}
                getAccessToken={session.getAccessToken}
              />
            ) : (
              <div className="si-qr-notice">
                <h1>QR request details</h1>
                <p>
                  {session.authenticated
                    ? "Connect the store wallet to view this request."
                    : "Log in with the store wallet to see this request and its payments."}
                </p>
                {!session.authenticated && session.login && (
                  <button
                    className="si-button si-primary"
                    type="button"
                    onClick={() => session.login?.()}
                  >
                    Log in
                  </button>
                )}
              </div>
            )}
          </>
        ) : (
          <DemoRouteNotice paying={false} />
        )}
      </main>
    </div>
  );
}
