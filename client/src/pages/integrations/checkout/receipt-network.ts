export { shortenAddress, transactionExplorerUrl } from "@/lib/dashboard-utils";

export function paymentNetworkLabel(chainId?: number | null): string {
  if (chainId === 1) return "Ethereum Mainnet";
  if (chainId === 11155111) return "Ethereum Sepolia";
  return chainId == null ? "Unknown network" : `Chain ${chainId} (historical)`;
}
