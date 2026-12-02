import { describe, expect, it } from "vitest";
import { getOwnedWalletSelection } from "../client/src/lib/owned-wallet";

const embedded = { address: "0x" + "ab".repeat(20), walletClientType: "privy" };
const external = { address: "0x" + "cd".repeat(20), walletClientType: "metamask" };
const other = { address: "0x" + "ef".repeat(20), walletClientType: "metamask" };
const user = { wallet: embedded, linkedAccounts: [{ ...external, type: "wallet", chainType: "ethereum" }] };

describe("selected Privy wallet", () => {
  it.each([[embedded, external], [external, embedded]])("uses the same owned external address and provider for either provider order", (first, second) => {
    const selected = getOwnedWalletSelection(user, [other, first, second]).selected;
    expect(selected?.address).toBe(external.address);
    expect(selected?.connected).toBe(external);
    expect(selected?.kind).toBe("external");
  });

  it("uses Privy's active linked external wallet when multiple external wallets are connected", () => {
    const secondUser = { ...user, linkedAccounts: [...user.linkedAccounts, { ...other, type: "wallet", chainType: "ethereum" }] };
    expect(getOwnedWalletSelection(secondUser, [embedded, external, other], other.address).selected?.connected).toBe(other);
    expect(getOwnedWalletSelection(user, [external, other], other.address).selected?.connected).toBe(external);
  });

  it("defaults a social login to its embedded wallet and respects an explicit switch", () => {
    const social = { ...user, linkedAccounts: [...user.linkedAccounts, { type: "google_oauth" }] };
    expect(getOwnedWalletSelection(social, [external, embedded]).selected?.connected).toBe(embedded);
    expect(getOwnedWalletSelection(social, [external, embedded], external.address).selected?.connected).toBe(external);
  });

  it("waits for the social account’s embedded signer when its connector is still starting", () => {
    const social = { linkedAccounts: [{ type: "email" },
      { ...external, type: "wallet", chainType: "ethereum" }, { ...embedded, type: "wallet", chainType: "ethereum" }] };
    const result = getOwnedWalletSelection(social, [external]).selected;
    expect(result?.address).toBe(embedded.address);
    expect(result?.connected).toBeUndefined();
  });

  it("honors an explicitly active embedded wallet beside a connected external wallet", () => {
    const { selected, choices } = getOwnedWalletSelection(user, [other, embedded, external], embedded.address);
    expect(selected?.connected).toBe(embedded);
    expect(choices.map(choice => choice.address)).toEqual([embedded.address, external.address]);
  });

  it("uses the connected embedded wallet for an embedded-only account", () => {
    const selected = getOwnedWalletSelection({ wallet: embedded }, [other, embedded]).selected;
    expect(selected?.connected).toBe(embedded);
    expect(selected?.kind).toBe("privy");
  });

  it("uses the linked address for reading without assigning an unrelated signer", () => {
    const selected = getOwnedWalletSelection(user, [other]).selected;
    expect(selected?.address).toBe(external.address);
    expect(selected?.connected).toBeUndefined();
  });

  it("excludes injected wallets without an Ethereum wallet identity in the Privy session", () => {
    expect(getOwnedWalletSelection({ linkedAccounts: [{ ...external, type: "smart_wallet", chainType: "ethereum" },
      { ...other, type: "wallet", chainType: "solana" }] }, [external, other]).selected).toBeNull();
    expect(getOwnedWalletSelection({ linkedAccounts: [] }, [external]).selected).toBeNull();
    expect(getOwnedWalletSelection(null, [external]).selected).toBeNull();
  });
});
