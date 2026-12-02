import { bundledTokenArtwork, defaultTokenArtwork } from "@/lib/token-artwork";

export interface Stablecoin {
  symbol: string;
  name: string;
  currency: string;
  contractAddress: string;
  decimals: number;
  icon: string;
  region: string;
  /**
   * Sera's minimum TRADE size for this token, populated from GET /tokens.
   *
   * Applies to Sera swaps and orders only — a swap is a trade. A plain ERC-20
   * transfer never touches Sera's contracts, so a direct payment has no
   * minimum at all. Undefined for entries in the static table below.
   */
  minTradeAmount?: number;
}

// Presentation metadata only. Contract addresses and precision come from CLOB /tokens.
type StablecoinDisplay = Pick<Stablecoin, "symbol" | "name" | "currency" | "icon" | "region">;
export const STABLECOINS: StablecoinDisplay[] = [
  // ── USD ──────────────────────────────────────────────────────────────────
  { symbol: "USDT", name: "Tether USD", currency: "USD", icon: "🇺🇸", region: "Americas" },
  { symbol: "USDC", name: "USD Coin", currency: "USD", icon: "🇺🇸", region: "Americas" },

  // ── SGD ──────────────────────────────────────────────────────────────────
  { symbol: "XSGD", name: "StraitsX SGD", currency: "SGD", icon: "🇸🇬", region: "Asia Pacific" },
  { symbol: "TNSGD", name: "TN SGD", currency: "SGD", icon: "🇸🇬", region: "Asia Pacific" },

  // ── MYR ──────────────────────────────────────────────────────────────────
  { symbol: "MYRT", name: "MYRT Ringgit", currency: "MYR", icon: "🇲🇾", region: "Asia Pacific" },

  // ── IDR ──────────────────────────────────────────────────────────────────
  { symbol: "IDRX", name: "IDRX Rupiah", currency: "IDR", icon: "🇮🇩", region: "Asia Pacific" },
  { symbol: "IDRT", name: "IDR Tether", currency: "IDR", icon: "🇮🇩", region: "Asia Pacific" },
  { symbol: "XIDR", name: "XIDR Rupiah", currency: "IDR", icon: "🇮🇩", region: "Asia Pacific" },

  // ── JPY ──────────────────────────────────────────────────────────────────
  { symbol: "JPYC", name: "JPY Coin", currency: "JPY", icon: "🇯🇵", region: "Asia Pacific" },
  { symbol: "GYEN", name: "GMO Yen", currency: "JPY", icon: "🇯🇵", region: "Asia Pacific" },

  // ── THB ──────────────────────────────────────────────────────────────────
  { symbol: "THBK", name: "THB Kaidex", currency: "THB", icon: "🇹🇭", region: "Asia Pacific" },
  { symbol: "THBT", name: "THB Token", currency: "THB", icon: "🇹🇭", region: "Asia Pacific" },

  // ── KRW ──────────────────────────────────────────────────────────────────
  { symbol: "KRW1", name: "KRW One", currency: "KRW", icon: "🇰🇷", region: "Asia Pacific" },
  { symbol: "KRWO", name: "KRW Onchain", currency: "KRW", icon: "🇰🇷", region: "Asia Pacific" },
  { symbol: "KRWIN", name: "KRW Internet", currency: "KRW", icon: "🇰🇷", region: "Asia Pacific" },

  // ── CNY / HKD ────────────────────────────────────────────────────────────
  { symbol: "CNHT", name: "CNH Tether", currency: "CNY", icon: "🇨🇳", region: "Asia Pacific" },
  { symbol: "CNGN", name: "cNGN Naira", currency: "NGN", icon: "🇳🇬", region: "Africa & Middle East" },
  { symbol: "HKDR", name: "HKD Reserve", currency: "HKD", icon: "🇭🇰", region: "Asia Pacific" },

  // ── AUD ──────────────────────────────────────────────────────────────────
  { symbol: "AUDD", name: "AUD Digital", currency: "AUD", icon: "🇦🇺", region: "Asia Pacific" },
  { symbol: "AUDF", name: "AUD Finance", currency: "AUD", icon: "🇦🇺", region: "Asia Pacific" },

  // ── NZD ──────────────────────────────────────────────────────────────────
  { symbol: "NZDD", name: "NZD Digital", currency: "NZD", icon: "🇳🇿", region: "Asia Pacific" },
  { symbol: "NZDS", name: "NZD Stable", currency: "NZD", icon: "🇳🇿", region: "Asia Pacific" },

  // ── PHP ──────────────────────────────────────────────────────────────────
  { symbol: "PHPC", name: "PHP Coin", currency: "PHP", icon: "🇵🇭", region: "Asia Pacific" },

  // ── EUR ──────────────────────────────────────────────────────────────────
  { symbol: "EURC", name: "Euro Coin", currency: "EUR", icon: "🇪🇺", region: "Europe" },
  { symbol: "EURT", name: "Euro Tether", currency: "EUR", icon: "🇪🇺", region: "Europe" },
  { symbol: "TNEUR", name: "TN EUR", currency: "EUR", icon: "🇪🇺", region: "Europe" },
  { symbol: "VEUR", name: "Verified EUR", currency: "EUR", icon: "🇪🇺", region: "Europe" },

  // ── GBP ──────────────────────────────────────────────────────────────────
  { symbol: "GBPA", name: "GBP Alliance", currency: "GBP", icon: "🇬🇧", region: "Europe" },
  { symbol: "TGBP", name: "GBP Tether", currency: "GBP", icon: "🇬🇧", region: "Europe" },
  { symbol: "VGBP", name: "Verified GBP", currency: "GBP", icon: "🇬🇧", region: "Europe" },

  // ── CHF ──────────────────────────────────────────────────────────────────
  { symbol: "VCHF", name: "Verified CHF", currency: "CHF", icon: "🇨🇭", region: "Europe" },
  { symbol: "CCHF", name: "Crypto CHF", currency: "CHF", icon: "🇨🇭", region: "Europe" },

  // ── TRY ──────────────────────────────────────────────────────────────────
  { symbol: "TRYB", name: "Turkish Lira", currency: "TRY", icon: "🇹🇷", region: "Europe" },

  // ── CAD ──────────────────────────────────────────────────────────────────
  { symbol: "CADC", name: "CAD Coin", currency: "CAD", icon: "🇨🇦", region: "Americas" },
  { symbol: "QCAD", name: "QCAD Dollar", currency: "CAD", icon: "🇨🇦", region: "Americas" },

  // ── BRL ──────────────────────────────────────────────────────────────────
  { symbol: "BRZ", name: "Brazilian Real", currency: "BRL", icon: "🇧🇷", region: "Americas" },
  { symbol: "BRLA", name: "BRL Alliance", currency: "BRL", icon: "🇧🇷", region: "Americas" },

  // ── MXN ──────────────────────────────────────────────────────────────────
  { symbol: "MXNT", name: "MXN Tether", currency: "MXN", icon: "🇲🇽", region: "Americas" },
  { symbol: "MXNB", name: "MXN Bridge", currency: "MXN", icon: "🇲🇽", region: "Americas" },

  // ── ARS ──────────────────────────────────────────────────────────────────
  { symbol: "ARZ", name: "ARS Zone", currency: "ARS", icon: "🇦🇷", region: "Americas" },
  { symbol: "ARC", name: "ARS Coin", currency: "ARS", icon: "🇦🇷", region: "Americas" },

  // ── ZAR ──────────────────────────────────────────────────────────────────
  { symbol: "ZARP", name: "ZAR Payment", currency: "ZAR", icon: "🇿🇦", region: "Africa & Middle East" },
  { symbol: "ZARU", name: "ZAR Universal", currency: "ZAR", icon: "🇿🇦", region: "Africa & Middle East" },

  // ── RUB ──────────────────────────────────────────────────────────────────
  { symbol: "A7A5", name: "A7A5 Ruble", currency: "RUB", icon: "🇷🇺", region: "Europe" },
];

export function getStablecoinBySymbol(symbol: string): StablecoinDisplay | undefined {
  if (!symbol) return undefined;
  return STABLECOINS.find((c) => c.symbol.toUpperCase() === symbol.toUpperCase());
}

export function getStablecoinLogoUrl(symbol: string): string {
  return bundledTokenArtwork(symbol) ?? defaultTokenArtwork;
}

export function getStablecoinDefaultLogoUrl(): string {
  return defaultTokenArtwork;
}

export function getRegions(): string[] {
  return [...new Set(STABLECOINS.map((c) => c.region))];
}

export function getStablecoinsByRegion(region: string): StablecoinDisplay[] {
  return STABLECOINS.filter((c) => c.region === region);
}
