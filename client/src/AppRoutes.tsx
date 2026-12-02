import { Suspense, lazy, useEffect, useLayoutEffect } from "react";
import { useLocation } from "wouter";
import { useSearch } from "wouter/use-browser-location";
import { isDemoAccessAllowed, isFeatureDemoPage } from "@shared/demo-access";
import { syncGuideMetadata } from "@shared/guide-metadata";
import ErrorBoundary from "./components/ErrorBoundary";
import { RouteLoadingFallback } from "./components/RouteLoadingFallback";
import { catalog, integrationPath } from "./pages/integrations/catalog";
import { DemoNavigationProvider } from "./pages/integrations/DemoNavigation";
import { IntegrationHeader } from "./pages/integrations/Navigation";
import { GuideLoadingContent } from "./pages/integrations/GuideLoadingContent";
import { routeQrRequestId } from "./pages/integrations/qr-request-path";
import NotFound from "./pages/NotFound";

const MerchantApp = lazy(() => import("./App"));
const DemoApp = lazy(() => import("./pages/integrations/DemoApp"));
const SwapGuide = lazy(() => import("./pages/swap-guide"));
const IntegrationGuide = lazy(() => import("./pages/integrations/IntegrationGuide"));

export default function AppRoutes() {
  const [path] = useLocation();
  const search = useSearch();
  const qrRequest = routeQrRequestId(path);
  const route = integrationPath(path);
  const flow = qrRequest ? "accept" : route?.flow;
  const guide = route?.guide;
  const checkout = /^\/pay\/demo\/(?:[^/]+|(?:receipt|history)\/[^/]+)\/?$/.test(path);
  const blocked = isFeatureDemoPage(path, search) && !isDemoAccessAllowed(window.location.hostname, search);

  useEffect(() => {
    syncGuideMetadata(path);
    if (flow && !guide && !blocked) {
      const previous = document.title;
      document.title = (qrRequest ? "QR payment request" : catalog[flow].demoTitle) + " | SeraPay";
      return () => { document.title = previous; };
    }
  }, [path, flow, guide, blocked, qrRequest]);
  useLayoutEffect(() => {
    if ((flow || checkout) && !window.location.hash) window.scrollTo(0, 0);
  }, [path, flow, checkout]);

  if (blocked) return <NotFound />;
  if (!flow && !checkout) {
    return <Suspense fallback={<RouteLoadingFallback />}><MerchantApp /></Suspense>;
  }

  return (
    <DemoNavigationProvider hostname={window.location.hostname} search={search}>
      <ErrorBoundary>
        <Suspense fallback={flow && guide ? (
          <div className="si-page">
            <IntegrationHeader flow={flow} />
            <GuideLoadingContent flow={flow} />
          </div>
        ) : <RouteLoadingFallback />}>
          {flow && guide
            ? flow === "swap" ? <SwapGuide /> : <IntegrationGuide key={flow} flow={flow} />
            : <DemoApp flow={flow} qrRequest={qrRequest} search={search} />}
        </Suspense>
      </ErrorBoundary>
    </DemoNavigationProvider>
  );
}
