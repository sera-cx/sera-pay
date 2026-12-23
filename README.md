# SeraPay

SeraPay is a stablecoin payment application for merchants who want to create payment links, generate branded QR codes, and track payment activity from a web dashboard.

## Sera API integration guides

Start on Ethereum Sepolia. Each guide includes a copyable implementation prompt, a manual walkthrough, and checks to run before switching to mainnet.

| Guide | What you can build |
| --- | --- |
| [Accept](https://pay.sera.cx/accept/guide) | Issue payment links for a merchant and track customer payments. |
| [Swap](https://pay.sera.cx/swap/guide) | Quote, sign, submit, and track a stablecoin swap. |
| [Transfer](https://pay.sera.cx/transfer/guide) | Build a token transfer, review the fee, sign, and broadcast. |
| [Set Rate](https://pay.sera.cx/set-rate/guide) | Place a limit order, follow its fills, and cancel the remainder. |

## Features

- Wallet-based merchant sign-in.
- Merchant dashboard for payment history, settings, menus, and developer tools.
- Branded QR payment links with saved logo, color, and style preferences.
- Stablecoin checkout flow with rate display and payment status tracking.
- Optional Cloudflare R2 storage for merchant logos and menu item images.
- Server-side integrations are kept behind API routes so secrets stay out of the browser bundle.

## Spice Flow checkout funding

On signed Ethereum mainnet links at `/pay/:encoded`, `/wallet/pay/:encoded` and
`/pay/demo/:encoded`, choose USDC and connect the paying wallet. **Fund with
Spice Flow** quotes the missing USDC on Ethereum. The wallet can use eligible
balances across nine networks, subject to liquidity. Robinhood Chain accepts
USDG only. The other networks use eligible USDC or non-stable assets.
Sepolia keeps the original checkout.

The Robinhood USDG to Ethereum USDC route relies on the unsupported pair
or network exception in [section 3.8 of the licence](LICENSE#L234-L239).
Before going live, check Sera’s current networks and tokens. The operator
must notify the licensor of the pair and network within ten business days
of first use. If Sera adds coverage, the exception ends 30 days after
Sera’s official sources show support. Keep the settlement records required
by section 3.12.

The server checks the signed link, merchant, payer and current payment status
before quoting and again before funding. Single-use merchant links require a
verifiable order or payment intent. For a conversion, checkout shows the total maximum
and funds only the shortfall in Sera’s wallet deposit. Existing balances
at Sera can reduce the required deposit to zero. A later rate change can require a new quote.
The demo requires a wallet that supports raw signing for direct transfers
and on-chain approvals. The checkout estimates 100,000 gas at the current
gas price per Ethereum payment or approval and budgets another 100,000
for an external Ethereum funding transfer. Actual network fees may vary.

The payer reviews the source, maximum debit, fees and any gas purchase before
funding. After delivery, SeraPay refreshes the balance and any conversion rate.
The payer then confirms the merchant payment separately. Only SeraPay's
payment flow handles stablecoin conversion, merchant credit and receipts.

Use the existing wallet provider once per checkout. For a Spicenet-hosted
installation, Spicenet manages the Privy app and approved origins. Set
`VITE_PRIVY_APP_ID` at build time and use the same app for server verification
(`PRIVY_APP_ID` defaults to `VITE_PRIVY_APP_ID`). Keep server credentials private.
Keep the existing wallet identity for an established installation. The
funding networks in `client/src/lib/checkout-chains.ts` are separate from
Sera's settlement network selector.

## Project Structure

```txt
client/        React/Vite frontend
server/        Express API server
drizzle/       Database schema and migrations
shared/        Shared types/constants
lib/           Internal packages and generated API helpers
scripts/       Development/build/start scripts
```

## Getting Started

```bash
pnpm install
cp .env.example .env
pnpm run dev
```

The development script starts the app on the first available local port, beginning at `3000`.

## Environment

Use `.env.example` as the template. Keep real values in `.env`, which is ignored by git.

Important groups:

- Database: `DATABASE_URL`
- Session/encryption: `SESSION_SECRET`, `SERA_CONFIG_ENCRYPTION_KEY`
- Wallet authentication: public app/client identifiers plus server-side verification values
- Sera API: `SERA_API_BASE_URL`, `SERA_API_TESTNET_BASE_URL`, optional platform API credentials
- Optional exchange graph: `GOLDSKY_GRAPHQL_URL`
- Cloudflare R2: `CLOUDFLARE_R2_*` server-side values

Do not commit real API keys, access tokens, private URLs, JWT keys, database URLs, or webhook secrets.
Keep local notes and audit logs under `logs/`; the folder is ignored by git and should stay local-only.

For production, `SESSION_SECRET` and `SERA_CONFIG_ENCRYPTION_KEY` must each be stable random values of at least 32 bytes. Generate each value separately:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

## Scripts

```bash
pnpm run dev      # start local development server
pnpm run check    # TypeScript validation
pnpm test         # Vitest test suite
pnpm run build    # production build
pnpm start        # start built app
```

## Feature demo database

The server applies pending feature demo migrations to its configured `DATABASE_URL` before serving merchant profiles and payment links. Deployments that use a separate migration role can provision the schema in advance with the same release image.

```sh
node scripts/migrate-feature-demos.mjs
```

The migration creates the `sera_demo` schema and its own migration journal, tables and triggers. Initial provisioning requires permission to create the schema. A runtime role using a pre-provisioned schema needs schema usage, journal read access, and access to demo tables. Startup and manual migrations share a transaction lock so replicas can start together. Demo invoices, transactions and QR requests use their own storage. Existing merchant checkouts continue to use the original tables.

## Storage

Merchant logos and menu images can be stored in Cloudflare R2 when configured. If a public R2 URL is not set, the app serves stored images through a backend proxy route so the bucket can remain private.

Each merchant stores one current logo reference in the merchant profile. QR style/color preferences are saved on the same merchant profile and reused on later sessions.

## Open Source Hygiene

Before publishing, run:

```bash
pnpm run check
pnpm test
pnpm run build
```

Also verify that `.env`, generated build output, local logs, and private deployment files are not included in git.

For a deeper release pass, use [docs/open-source-sanitization-prompt.md](docs/open-source-sanitization-prompt.md).

