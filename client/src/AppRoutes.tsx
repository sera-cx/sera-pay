import { Suspense, lazy, useEffect, useLayoutEffect } from "react";
import { Redirect, useLocation } from "wouter";
import { useSearch } from "wouter/use-browser-location";
import { publicDemoRedirect } from "@shared/demo-routes";
import { syncGuideMetadata } from "@shared/guide-metadata";
import ErrorBoundary from "./components/ErrorBoundary";
import { RouteLoadingFallback } from "./components/RouteLoadingFallback";
import { integrationPath } from "./pages/integrations/catalog";
import { IntegrationHeader } from "./pages/integrations/Navigation";
import { GuideLoadingContent } from "./pages/integrations/GuideLoadingContent";
import { routeQrRequestId } from "./pages/integrations/qr-request-path";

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
  const redirect = publicDemoRedirect(path, search, window.location.hash);

  useEffect(() => {
    if (redirect) return;
    syncGuideMetadata(path + search);
    if (qrRequest) {
      const previous = document.title;
      document.title = "QR payment request | SeraPay";
      return () => { document.title = previous; };
    }
  }, [path, search, qrRequest, redirect]);
  useLayoutEffect(() => {
    if ((flow || checkout) && !window.location.hash) window.scrollTo(0, 0);
  }, [path, flow, checkout]);

  if (redirect) return <Redirect to={redirect} replace />;
  if (!flow && !checkout) {
    return <Suspense fallback={<RouteLoadingFallback />}><MerchantApp /></Suspense>;
  }

  return (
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
  );
}
