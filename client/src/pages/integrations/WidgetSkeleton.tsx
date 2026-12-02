import { catalog, type Flow } from "./catalog";
import { DemoIntro } from "./DemoIntro";
import { GuideLoadingContent } from "./GuideLoadingContent";
import { IntegrationHeader } from "./DemoHeader";
import { useWidgetNetwork } from "./DemoNetwork";

export function MerchantProfilePlaceholder() {
  return <div className="si-store-header si-store-loading" aria-label="Loading store profile" role="status">
    <span /><span />
  </div>;
}

export function WidgetSkeleton({ flow }: { flow: Flow }) {
  const trades = flow === "swap" || flow === "set-rate";
  const hasPair = trades || flow === "accept";
  return (
    <div className="si-widget-fields" role="status" aria-label="Loading demo">
      <div className="si-widget-field" aria-hidden="true">
        <span className="si-field-label">{flow === "accept" ? "I receive" : "You send"}</span>
        <div className="si-skeleton si-skeleton-field si-skeleton-amount" />
      </div>
      <div className={hasPair ? "si-widget-field si-widget-second" : "si-widget-field"} aria-hidden="true">
        {hasPair && <div className="si-skeleton si-skeleton-flip" />}
        <span className="si-field-label">
          {flow === "accept" ? "Customer pays" : trades ? "You receive" : "Recipient wallet"}
        </span>
        <div className={flow === "transfer" ? "si-skeleton si-skeleton-field" : "si-skeleton si-skeleton-field si-skeleton-amount"} />
      </div>
      {(flow === "set-rate" || flow === "accept") && (
        <div className="si-opening-extra" data-flow={flow} aria-hidden="true"><span className="si-skeleton" /></div>
      )}
      <div className="si-skeleton si-skeleton-action" aria-hidden="true" />
    </div>
  );
}

export function DemoRouteNotice({ paying }: { paying: boolean }) {
  return (
    <section className="si-widget" role="alert">
      <h1>{paying ? "This payment link needs to be replaced" : "Invalid network"}</h1>
      <p>{paying ? "Ask the merchant for a new signed invoice link." : "Choose Sepolia or Live in the header."}</p>
    </section>
  );
}

export function IntegrationRouteSkeleton({
  flow,
  guide,
  paying,
  requestDetail = false,
}: {
  flow: Flow;
  guide?: boolean;
  paying: boolean;
  requestDetail?: boolean;
}) {
  const { network } = useWidgetNetwork();
  return (
    <div className="si-page">
      <IntegrationHeader flow={flow} guide={guide} paying={paying} />
      {guide ? <GuideLoadingContent flow={flow} /> : (
        <main className="si-demo-page">
          {requestDetail ? <div className="si-qr-detail-skeleton" role="status" aria-label="Loading QR request"><i className="si-skeleton" /><i className="si-skeleton" /></div> : paying || !network ? <DemoRouteNotice paying={paying} /> : (
            <section className="si-widget si-guided" aria-label={`${catalog[flow].title} demo`}>
              <DemoIntro flow={flow} />
              <div className="si-demo-workspace">
                <WidgetSkeleton flow={flow} />
                <div className="si-demo-tools" aria-hidden="true"><div className="si-skeleton si-opening-guide" /></div>
              </div>
            </section>
          )}
        </main>
      )}
    </div>
  );
}
