import { useDemoNavigation } from "./DemoNavigation";
import { BookOpen } from "lucide-react";
import { Link } from "wouter";
import { useSearch } from "wouter/use-browser-location";
import { widgetGuidePath } from "@shared/integration-widget";
import { catalog, type Flow } from "./catalog";
import { IntegrationHeader } from "./DemoHeader";
import { IntegrationWidget } from "./Widget";
import { DemoRouteNotice } from "./WidgetSkeleton";
import { MerchantQrRequests } from "./MerchantQrRequests";
import { TransactionHistory } from "./TransactionHistory";
import { useWidgetNetwork } from "./DemoNetwork";

export default function Showcase({ flow }: { flow: Flow }) {
  const demo = useDemoNavigation();
  const rawSearch = useSearch();
  const search = new URLSearchParams(rawSearch);
  const { network } = useWidgetNetwork();
  const legacyPayment = flow === "accept" && search.has("payment");
  return (
    <div className="si-page">
      <IntegrationHeader flow={flow} paying={legacyPayment} />
      <main className="si-demo-page">
        {network && !legacyPayment ? (
          <>
            <IntegrationWidget
              key={network}
              flow={flow}
              network={network}
              acceptSearch={flow === "accept" ? rawSearch : undefined}
              guideLink={
                <Link
                  className="si-button"
                  href={demo.href(widgetGuidePath(flow, network))}
                >
                  <BookOpen size={16} aria-hidden="true" />{" "}
                  {catalog[flow].title} API integration guide
                </Link>
              }
            />
            {flow === "accept" && <MerchantQrRequests network={network} />}
            <TransactionHistory flow={flow} network={network} />
          </>
        ) : (
          <DemoRouteNotice paying={legacyPayment} />
        )}
      </main>
    </div>
  );
}
