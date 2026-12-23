import type { Chain } from "viem";
import { arbitrum, base, bsc, citrea, mainnet, monad, polygon } from "viem/chains";

export const mainnetRpc = import.meta.env.VITE_MAINNET_RPC_URL || "https://ethereum-rpc.publicnode.com";
// Keep wallet discovery separate from Sera's settlement network picker.
export const rpcOverrides: Record<number, string> = {
  1: mainnetRpc,
  56: "https://bsc-dataseed.bnbchain.org",
  137: "https://polygon.drpc.org",
  143: "https://rpc.monad.xyz",
  4114: "https://rpc.mainnet.citrea.xyz",
  4663: "https://rpc.mainnet.chain.robinhood.com",
  8453: "https://mainnet.base.org",
  42161: "https://arb1.arbitrum.io/rpc",
  99901: "https://rpc.elysium.kinetiq.xyz",
};
export const fundingChains = Object.keys(rpcOverrides).map(Number);

// Privy checks the wallet chain list before permitting a switch. Keep the
// existing default chain and only add missing networks on checkout routes.
const networks: Chain[] = [
  mainnet, bsc, polygon, monad, citrea, base, arbitrum,
  {
    id: 4663, name: "Robinhood Chain", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [rpcOverrides[4663]] } },
    blockExplorers: { default: { name: "Blockscout", url: "https://robinhoodchain.blockscout.com" } },
  },
  {
    id: 99901, name: "Elysium Mainnet", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 },
    rpcUrls: { default: { http: [rpcOverrides[99901]] } },
    blockExplorers: { default: { name: "Elysium Explorer", url: "https://elysiumexplore.com" } },
  },
];

export function checkoutWalletChains(existing: readonly Chain[]): Chain[] {
  const ids = new Set(existing.map(chain => chain.id));
  return [...existing, ...networks.filter(chain => !ids.has(chain.id)).map(chain => ({
    ...chain, rpcUrls: { default: { http: [rpcOverrides[chain.id]] } },
  }))];
}
