import { useDemoNavigation } from "./DemoNavigation";
import { Link } from "wouter";
import { SeraPayHeader } from "@/components/SeraPayHeader";
import {
  widgetDemoPath,
  widgetGuidePath,
  widgetNetworks,
} from "@shared/integration-widget";
import { catalog, flows, type Flow } from "./catalog";
import { useWidgetSession } from "./WidgetSession";
import { useWidgetNetwork } from "./DemoNetwork";
import { widgetNetworkConfig } from "./widget-api";

export function IntegrationNav({
  flow,
  guide = false,
  paying = false,
}: {
  flow: Flow;
  guide?: boolean;
  paying?: boolean;
}) {
  const { network, preferred } = useWidgetNetwork();
  const demo = useDemoNavigation();
  const linkToGuides = guide || !demo.allowed;
  const linkNetwork = paying ? preferred : (network ?? "sepolia");
  return (
    <nav
      className="si-nav"
      aria-label={linkToGuides ? "Integration guides" : "Sera integrations"}
    >
      {flows.map((name) => (
        <Link
          key={name}
          href={demo.href(
            linkToGuides
              ? widgetGuidePath(name, linkNetwork)
              : widgetDemoPath(name, linkNetwork)
          )}
          aria-current={name === flow && linkToGuides === guide ? "page" : undefined}
        >
          {catalog[name].title}
        </Link>
      ))}
    </nav>
  );
}

export function IntegrationNetworkPicker() {
  const { network, selectNetwork } = useWidgetNetwork();
  return (
    <div className="si-network-picker" role="group" aria-label="Network">
      {widgetNetworks.map((option) => (
        <button
          key={option}
          type="button"
          title={widgetNetworkConfig[option].name}
          aria-pressed={network === option}
          onClick={() => selectNetwork(option)}
        >
          {widgetNetworkConfig[option].label}
        </button>
      ))}
    </div>
  );
}

export function IntegrationHeader({
  flow,
  guide = false,
  paying = false,
}: {
  flow: Flow;
  guide?: boolean;
  paying?: boolean;
}) {
  const session = useWidgetSession();
  const login =
    session.ready && !session.authenticated ? session.login : undefined;
  const logout = session.authenticated ? session.logout : undefined;
  return (
    <SeraPayHeader
      className={guide ? "si-integration-header" : "si-integration-header si-demo-header"}
      maxWidth={guide ? 1240 : "var(--si-demo-width)"}
      paddingInline={guide ? undefined : "var(--si-demo-gutter)"}
      centerContent={
        <IntegrationNav flow={flow} guide={guide} paying={paying} />
      }
      afterLogoContent={paying ? undefined : <IntegrationNetworkPicker />}
      walletAddress={session.walletAddress ?? undefined}
      walletChoices={session.walletChoices}
      primaryAction={login ? { label: "Log in", onClick: () => login() } : undefined}
      disconnectAction={
        logout ? { label: "Log out", onClick: logout } : undefined
      }
      rightContent={
        logout && !session.walletAddress ? (
          <button type="button" className="si-button" onClick={logout}>
            Log out
          </button>
        ) : undefined
      }
    />
  );
}
