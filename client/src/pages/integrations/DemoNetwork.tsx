import { createContext, useContext, useEffect, useState } from "react";
import { useLocation } from "wouter";
import { withDemoAccess } from "@shared/demo-access";
import { routeQrRequestId } from "./qr-request-path";
import { clearAcceptParams, hasAcceptParams } from "./accept-url";
import {
  readWidgetNetwork,
  type WidgetNetwork,
} from "@shared/integration-widget";

const storageKey = "serapay-integration-network";

function rememberedNetwork(): WidgetNetwork {
  try {
    return localStorage.getItem(storageKey) === "live" ? "live" : "sepolia";
  } catch {
    return "sepolia";
  }
}

export function useWidgetNetworkPreference(
  search: URLSearchParams,
  usePreference: boolean,
) {
  const [path, navigate] = useLocation();
  const [preferred, setPreferred] = useState(rememberedNetwork);
  const acceptDemo = /^\/accept\/?$/.test(path) && !search.has("payment");
  const network = readWidgetNetwork(
    search,
    usePreference && !(acceptDemo && hasAcceptParams(search)) ? preferred : "sepolia",
  );
  const explicitlySelected =
    usePreference && search.has("network") ? network : null;

  useEffect(() => {
    if (!explicitlySelected) return;
    setPreferred(explicitlySelected);
    try {
      localStorage.setItem(storageKey, explicitlySelected);
    } catch {
      // The current tab can still use the selection if storage is unavailable.
    }
  }, [explicitlySelected]);

  function selectNetwork(next: WidgetNetwork) {
    if (next === network) return;
    if (routeQrRequestId(path)) {
      navigate(withDemoAccess(`/accept?network=${next}#qr-requests`, search));
      return;
    }
    const updated = acceptDemo ? clearAcceptParams(search) : new URLSearchParams(search);
    updated.set("network", next);
    navigate(`${path}?${updated}${window.location.hash}`, { replace: true });
  }

  return { network, preferred, selectNetwork };
}

type WidgetNetworkState = ReturnType<typeof useWidgetNetworkPreference>;
const WidgetNetworkContext = createContext<WidgetNetworkState | null>(null);

export const WidgetNetworkProvider = WidgetNetworkContext.Provider;

export function useWidgetNetwork() {
  const context = useContext(WidgetNetworkContext);
  if (!context) throw new Error("WidgetNetworkProvider is required.");
  return context;
}
