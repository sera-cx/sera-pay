export const DEFAULT_MERCHANT_NAME = "My Store";

/** Older profiles and signed links could contain an automatically generated display name. */
export function customMerchantName(name: unknown, walletAddress?: string | null, nameIsCustom = false): string {
  if (typeof name !== "string") return "";
  const trimmed = name.trim();
  if (nameIsCustom) return trimmed;
  if (trimmed === DEFAULT_MERCHANT_NAME) return "";
  const wallet = walletAddress?.toLowerCase();
  if (wallet && /^0x[0-9a-f]{40}$/.test(wallet)) {
    const candidate = trimmed.toLowerCase();
    if (candidate === wallet || candidate === wallet.slice(0, 6) + "..." + wallet.slice(-4)) return "";
  }
  return trimmed;
}

export function publicMerchantName(name: unknown, walletAddress?: string | null, nameIsCustom = false): string {
  return customMerchantName(name, walletAddress, nameIsCustom) || DEFAULT_MERCHANT_NAME;
}

export function checkoutMerchantName(merchant?: { name: string; walletAddress: string; nameIsCustom?: boolean } | null) {
  if (!merchant) return {};
  const name = publicMerchantName(merchant.name, merchant.walletAddress, merchant.nameIsCustom);
  return { merchantName: name, ...(merchant.nameIsCustom && { merchantNameIsCustom: true }) };
}
