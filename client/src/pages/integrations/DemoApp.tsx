import { Suspense, lazy, useEffect, type ReactNode } from "react";
import { checkoutWalletChains } from "@/lib/checkout-chains";
import { Route, Switch, useRoute } from "wouter";
import { PrivyProvider } from "@privy-io/react-auth";
import { useQueryClient } from "@tanstack/react-query";
import { mainnet, sepolia } from "wagmi/chains";
import { RouteLoadingFallback } from "@/components/RouteLoadingFallback";
import { privyConfig, seraAccountLoginMethods } from "@/lib/privy-config";
import { finishPendingWalletLogout } from "@/lib/sera-wallet-access";
import type { WidgetNetwork } from "@shared/integration-widget";
import type { Flow } from "./catalog";
import { WidgetNetworkProvider, useWidgetNetworkPreference } from "./DemoNetwork";
import { WidgetSessionProvider } from "./WidgetSession";
import { IntegrationRouteSkeleton } from "./WidgetSkeleton";
import { widgetTokenQuery } from "./widget-data";
import styles from "./demo.css?inline";

const Showcase = lazy(() => import("./Showcase"));
const QrDetail = lazy(() => import("./MerchantQrDetail"));
const Checkout = lazy(() => import("./checkout/CheckoutEntry"));
const Receipt = lazy(() => import("./checkout/ReceiptPage"));
const PayerHistory = lazy(() => import("./checkout/PayerHistoryPage"));

const settlementChains = [mainnet, sepolia];
const checkoutChains = checkoutWalletChains(settlementChains);

function DemoWallet({ children, network }: { children: ReactNode; network: WidgetNetwork | null }) {
  const [isCheckout] = useRoute("/pay/demo/:encoded");
  if (!privyConfig.appId) return children;
  return (
    <PrivyProvider
      appId={privyConfig.appId}
      clientId={privyConfig.clientId || undefined}
      config={{
        supportedChains: isCheckout ? checkoutChains : settlementChains,
        defaultChain: network === "sepolia" ? sepolia : mainnet,
        loginMethods: ["wallet", ...seraAccountLoginMethods],
        ...(privyConfig.walletConnectCloudProjectId ? { walletConnectCloudProjectId: privyConfig.walletConnectCloudProjectId } : {}),
        appearance: {
          theme: "light", accentColor: "#00C853", logo: "/icon-512.png",
          landingHeader: "Log in to SeraPay", loginMessage: "Accept stablecoins from anywhere in the world.",
          showWalletLoginFirst: false, walletChainType: "ethereum-only",
        },
        embeddedWallets: { ethereum: { createOnLogin: "users-without-wallets" } },
        legal: { termsAndConditionsUrl: "https://sera.cx/terms", privacyPolicyUrl: "https://sera.cx/privacy" },
      }}>
      <WidgetSessionProvider>{children}</WidgetSessionProvider>
    </PrivyProvider>
  );
}

export default function DemoApp({ flow, qrRequest, search }: {
  flow?: Flow; qrRequest?: string; search: string;
}) {
  const params = new URLSearchParams(search);
  const legacyLink = flow === "accept" && !qrRequest && params.has("payment");
  const state = useWidgetNetworkPreference(params, Boolean(flow && !legacyLink));
  const cache = useQueryClient();
  const network = flow && !legacyLink ? state.network : null;
  useEffect(() => {
    if (network && !qrRequest) void cache.prefetchQuery(widgetTokenQuery(network));
  }, [cache, network, qrRequest]);
  useEffect(() => {
    const resume = () => { void finishPendingWalletLogout().catch(() => undefined); };
    resume();
    window.addEventListener("online", resume);
    return () => window.removeEventListener("online", resume);
  }, []);

  let content: ReactNode;
  if (qrRequest) content = <QrDetail id={qrRequest} />;
  else if (flow) content = <Showcase key={flow} flow={flow} />;
  else content = (
    <Switch>
      <Route path="/pay/demo/receipt/:txId" component={Receipt} />
      <Route path="/pay/demo/history/:address">
        {privyConfig.appId ? <PayerHistory /> : (
          <main className="mx-auto mt-16 max-w-md px-4"><h1>Wallet sign-in unavailable</h1>
            <p>Wallet sign-in is required to view your payment history.</p></main>
        )}
      </Route>
      <Route path="/pay/demo/:encoded" component={Checkout} />
    </Switch>
  );

  return (
    <WidgetNetworkProvider value={state}>
      <style>{styles}</style>
      <Suspense fallback={flow
        ? <IntegrationRouteSkeleton flow={flow} paying={legacyLink} requestDetail={Boolean(qrRequest)} />
        : <RouteLoadingFallback />}>
        {legacyLink ? content : <DemoWallet network={network}>{content}</DemoWallet>}
      </Suspense>
    </WidgetNetworkProvider>
  );
}
