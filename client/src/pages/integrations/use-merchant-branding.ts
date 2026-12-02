import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { BrandingUpdate } from "@/components/MerchantBrandingEditor";
import type { MerchantProfile } from "@/hooks/use-merchant";
import { useWidgetSession } from "./WidgetSession";

export type MerchantBranding = Pick<MerchantProfile,
  "walletAddress" | "name" | "logoData" | "qrFgColor" | "qrBgColor" | "qrStyle" | "qrMode"
> & { nameIsCustom?: boolean };

export function useMerchantBranding() {
  const { ready, authenticated, walletAddress, getAccessToken } = useWidgetSession();
  const owner = walletAddress?.toLowerCase();
  const key = ["demo-merchant-branding", owner] as const;
  const cache = useQueryClient();

  async function request(fields?: BrandingUpdate, signal?: AbortSignal): Promise<MerchantBranding> {
    const token = await getAccessToken?.();
    if (!owner || !token) throw new Error("Sign in again to access your store profile.");
    const response = await fetch(`/api/integration-demo/merchant/branding/${owner}`, {
      method: fields ? "PUT" : "GET",
      headers: { Authorization: `Bearer ${token}`, ...(fields && { "Content-Type": "application/json" }) },
      ...(fields && { body: JSON.stringify(fields) }),
      signal,
      cache: "no-store",
    });
    if (response.status === 503 && !fields)
      throw new Error("Store profiles are temporarily unavailable. Try again shortly.");
    if (!response.ok) {
      const detail = await response.json().catch(() => null);
      const message = typeof detail?.error === "string" && detail.error.length < 200 && !/[<>]/.test(detail.error) ? detail.error : null;
      throw new Error(message || "Could not access your store profile. Try again.");
    }
    const profile = await response.json() as MerchantBranding;
    if (profile.walletAddress?.toLowerCase() !== owner) throw new Error("The store profile does not match the connected wallet.");
    return profile;
  }

  const profile = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => request(undefined, signal),
    enabled: Boolean(ready && authenticated && owner && getAccessToken),
    staleTime: 30_000,
    retry: false,
  });

  async function saveProfile(fields: BrandingUpdate) {
    const updated = await request(fields);
    await cache.cancelQueries({ queryKey: key, exact: true });
    if (cache.getQueryState(key)) cache.setQueryData(key, updated);
    return updated;
  }

  return { profile, saveProfile };
}
