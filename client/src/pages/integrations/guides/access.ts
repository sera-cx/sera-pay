import type { WidgetFlow } from "@shared/integration-widget";

export const typedDataSigningGuidance = "Use the connected wallet’s viem signTypedData method. If calling MetaMask’s eth_signTypedData_v4 directly, pass [owner, serializedTypedData]. The JSON string must include types.EIP712Domain matching the fields in the signing domain. Encode large integers as decimal strings.";

export const apiOriginGuidance = "Have the browser call your own backend on the same origin. For public signing settings, expose a read-only handler that fetches GET /config and GET /system/time from the selected Sera host without a credential. Allowlist the network and upstream paths. Keep private CLOB calls on your backend.";

export const keyLimitRecovery = {
  limit: "Each wallet can have 10 active API keys per network. At the limit, the owner can keep using an enabled browser. To enable a new one, they can reset all keys or remove one unused key.",
  reset: "Resetting all keys takes two gas-free signatures. Before the first, show the wallet and network. Explain that apps and browsers using those keys will lose access. When the owner confirms, sign ManageApiKey with action=revoke_all and send it to POST /api-keys/revoke-all.",
  replace: "After Sera confirms the reset, fetch fresh Sera time and sign action=create for POST /api-keys. Save the new key for this wallet and network. If the owner declines this second signature, retry only creation. If a reset response is lost, check the signed key list before continuing.",
  single: "To free just one slot, sign action=list for POST /api-keys/list. Let the owner select and confirm an unused key. Sign action=revoke_<api_key> and send the selected ID as api_key to POST /api-keys/revoke.",
  conflict: "Never revoke a key automatically. If Sera reports a reused signature, offer a fresh signature for the intended action. For any other HTTP 409, show the error and preserve the current keys.",
};
export const keyConflictGuidance = Object.values(keyLimitRecovery).join(" ");

export const flowAccess = {
  swap: {
    public: "Get a live estimate with POST /swap/quote. For guests, use a disposable preview address as owner_address and recipient and show only the estimate. After login, request a fresh quote for the connected wallet and actual recipient before signing.",
    wallet: "Sign the reviewed swap in the wallet. POST /swap accepts the signed intent without an API key.",
    key: "Use the payer’s key for balances, an on-chain approval through Sera when needed, and order and fill status.",
  },
  transfer: {
    public: "Select a token, enter the recipient and review the amount. The network fee is available after Sera builds the transfer.",
    wallet: "Log in with the sender’s wallet. Review the network fee and sign the exact transfer.",
    key: "The sender’s key is required for balances, POST /transfer and POST /transfer/send. A broadcast hash means submitted.",
  },
  "set-rate": {
    public: "Choose a market and preview a price. On Sepolia, a guest can call POST /orders/preview with a disposable preview address as owner_address. Mainnet also supports an exact local order review. After login, rebuild the order for the connected wallet and review it before signing.",
    wallet: "The owner signs to place or cancel an order. POST /orders and POST /orders/cancel accept those signatures without an API key.",
    key: "Use the owner’s key to check or fund the vault and to read order status and fills.",
  },
  accept: {
    public: "Preview the payment terms. Anyone with an issued link can see its token and network. The merchant can set an amount or let the customer enter one at checkout.",
    wallet: "The merchant signs in to issue a link to their own wallet. Link creation uses the app’s verified login and does not require a merchant CLOB key.",
    key: "At checkout, the payer’s key is used for direct transfers and for checking conversion settlement. The merchant’s receiving address comes from the signed link.",
  },
} satisfies Record<WidgetFlow, { public: string; wallet: string; key: string }>;
