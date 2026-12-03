import {
  lazy, Suspense,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import {
  ArrowDownUp,
  LoaderCircle,
  LogIn,
} from "lucide-react";
import { Link } from "wouter";
import { MerchantPaymentQrCode } from "./MerchantPaymentQrCode";
import { useMerchantBranding } from "./use-merchant-branding";
import { formatUnits } from "viem";
import { z } from "zod";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { getSeraPublicErrorCode } from "@shared/demo/sera-errors";
import type { WidgetNetwork } from "@shared/integration-widget";
import { amountStringSchema, directCheckoutLimitMessage, exceedsDirectCheckoutLimit } from "@shared/demo/gateway";
import { CopyValue } from "./CopyValue";
import { useDemoNavigation } from "./DemoNavigation";
import { merchantQrRequestPath, qrRequestsKey } from "./qr-request-path";
import { Code } from "../swap-guide/components/ui";
import { catalog, type Flow } from "./catalog";
import {
  getWidgetOrder,
  getWidgetQuote,
  createDemoInvoice,
  prepareTransfer,
  widgetAmount,
  widgetNetworkConfig,
  widgetRate,
  widgetReceiver,
  type WidgetToken,
} from "./widget-api";
import { useWidgetSession } from "./WidgetSession";
import { signAndSubmitSeraTransaction, TransferNotSubmittedError } from "@/lib/sera-transaction";
import { AcceptLinkOptions } from "./AcceptFields";
import { clearAcceptParams, isAcceptAmountDraft, readAcceptParams, type AcceptUrlForm } from "./accept-url";
import { replaceAcceptSearch, useAcceptDemoForm } from "./use-accept-demo-form";
import { TokenPicker } from "./TokenPicker";
import { SERAPAY_LOGO_URL } from "@/components/SeraPayHeader";
import { WalletBalanceNotice } from "@/components/WalletBalanceNotice";
import { TokenFieldLabel } from "./TokenBalance";
import { useWidgetBalances } from "./widget-balances";
import { MerchantProfilePlaceholder, WidgetSkeleton } from "./WidgetSkeleton";
import { DemoIntro } from "./DemoIntro";
import { SwapExecution } from "./SwapExecution";
import { swapAmount, useSwapEstimate } from "./use-swap-estimate";
import { swapApprovalAmount } from "./swap-execution";
import { SetRateExecution } from "./SetRateExecution";
import {
  expiryChoices,
  expiryLabels,
  linkExpiresAt,
  type LinkExpiry,
} from "@/lib/payment-link-expiry";
import { widgetTokenQuery } from "./widget-data";
import { clearTransferGuard, discardRejectedTransfer, readTransferGuard, rememberTransfer, saveTransferGuard, type BrowserTransfer } from "./payment-history";
import { historyQueryKey } from "./transaction-history-types";

const MerchantProfileHeader = lazy(() => import("./MerchantProfileHeader"));

const invoiceStorageKey = "sera:last-invoice-request";

const actionText: Record<Flow, string> = {
  swap: "Review swap",
  transfer: "Review transfer",
  "set-rate": "Preview order",
  accept: "Create payment link",
};
type WidgetResult =
  | { kind: "quote"; spends: string; minimum: string; rate: string; expiresAt: number; review: Awaited<ReturnType<typeof getWidgetQuote>>["review"] }
  | {
      kind: "order";
      order: Awaited<ReturnType<typeof getWidgetOrder>> | null;
      spends: string;
      receives: string;
      rate: string;
      adjusted: boolean;
    }
  | ({ kind: "transfer"; amount: string; receiver: string } & Awaited<ReturnType<typeof prepareTransfer>>)
  | { kind: "transfer-details"; amount: string; receiver: string }
  | { kind: "payment-details"; receives: string; pays: string; expiry: LinkExpiry; singleUse: boolean; reference: string }
  | {
      kind: "payment";
      qrRequestId: string;
      url: string;
      reference: string;
      receives: string;
      pays: string;
      expiresAt?: number;
      singleUse: boolean;
    };

function ErrorNotice({ children }: { children: ReactNode }) {
  return (
    <p className="si-widget-error" role="alert">
      {children}
    </p>
  );
}

function Summary({ rows }: { rows: [string, string][] }) {
  return (
    <dl className="si-widget-summary">
      {rows.map(([label, value]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function useQuoteSeconds(expiresAt?: number) {
  const [seconds, setSeconds] = useState(0);
  useLayoutEffect(() => {
    if (!expiresAt) return;
    const deadline = expiresAt;
    function update() {
      const left = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
      setSeconds(left);
      if (!left) window.clearInterval(timer);
    }
    const timer = window.setInterval(update, 500);
    update();
    return () => window.clearInterval(timer);
  }, [expiresAt]);
  return expiresAt ? seconds : 0;
}

function PaymentOutput({ result, network }: {
  result: Extract<WidgetResult, { kind: "payment" | "payment-details" }>;
  network: WidgetNetwork;
}) {
  const demo = useDemoNavigation();
  const issued = result.kind === "payment";
  const { profile } = useMerchantBranding();
  const expiresAt = issued ? result.expiresAt : undefined;
  const [expired, setExpired] = useState(() => expiresAt !== undefined && expiresAt <= Date.now());
  useEffect(() => {
    if (expiresAt === undefined) return;
    const timer = setTimeout(() => setExpired(true), Math.max(0, expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [expiresAt]);
  const summary = <Summary rows={[
    ["Reference", result.reference || "Not provided"],
    ["I receive", result.receives],
    ["Customer pays", result.pays],
    ["Link expiry", issued ? (expiresAt ? new Date(expiresAt).toLocaleString() : "No expiry") : expiryLabels[result.expiry]],
    ["Use", result.singleUse ? "Single-use" : "Reusable"],
  ]} />;
  if (expired) return (
    <div className="si-widget-output" role="status">
      <strong>Payment link expired</strong>
      <p>Start another invoice to get a new payment QR code.</p>
      {summary}
      {issued && <Link className="si-history-detail" href={demo.href(merchantQrRequestPath(result.qrRequestId, network))}>View request details</Link>}
    </div>
  );

  const networkName = widgetNetworkConfig[network].name;
  const value = issued ? result.url : [
    "SeraPay sample · no payment requested",
    networkName,
    "Merchant receives: " + result.receives,
    "Customer pays: " + result.pays,
  ].join("\n");
  return (
    <div className="si-widget-output si-widget-payment">
      <figure className="si-payment-qr">
        <figcaption>
          <h2>{issued ? "Payment QR code" : "Sample QR code"}</h2>
          <p>{issued
            ? `Scan to open checkout on ${networkName}.`
            : "Scan to read the example payment terms. Log in to create a QR code customers can pay."}</p>
        </figcaption>
        <MerchantPaymentQrCode
          downloadable={issued}
          profile={issued ? profile.data : undefined}
          value={value}
          logoSrc={SERAPAY_LOGO_URL}
          size={issued ? 320 : 200}
          title={`${networkName} ${issued ? "payment link" : "sample"} QR code`}
        />
      </figure>
      {summary}
      {issued && (
        <div className="si-actions">
          <CopyValue label="Copy payment link" value={result.url} primary />
          <a className="si-button" href={result.url} target="_blank" rel="noreferrer">
            View customer payment page
          </a>
          <Link className="si-request-details-link" href={demo.href(merchantQrRequestPath(result.qrRequestId, network))}>View request details</Link>
        </div>
      )}
    </div>
  );
}

function WidgetOutput({
  result,
  network,
  remaining,
  guest,
}: {
  result: WidgetResult;
  network: WidgetNetwork;
  remaining: number;
  guest: boolean;
}) {
  if (result.kind === "quote") {
    return (
      <div className="si-widget-output" aria-live="polite">
        <Summary
          rows={[
            ["You send", result.spends],
            ["Minimum rate", result.rate],
            [guest ? "Estimated minimum received" : "Minimum received", result.minimum],
          ]}
        />
        <p aria-live="off">
          {!remaining ? "Quote expired. Refresh for the current price."
            : guest ? `Price estimate · expires in ${remaining}s. Log in for a fresh quote for your wallet.`
            : !result.review ? "Refresh this quote to enable wallet signing."
            : `Quote expires in ${remaining}s.`}
        </p>
      </div>
    );
  }
  if (result.kind === "order")
    return (
      <div className="si-widget-output" aria-live="polite">
        <Summary
          rows={[
            ["You send", result.spends],
            ["You receive", result.receives],
            ["Preview rate", result.rate],
          ]}
        />
        {guest && <p>Log in to review this order for your wallet before placing it.</p>}
        {result.adjusted && <p>Market increments adjusted the amounts above. Review them before placing your order.</p>}
      </div>
    );
  if (result.kind === "transfer-details") return (
    <div className="si-widget-output" aria-live="polite">
      <Summary rows={[["You send", result.amount], ["Recipient", result.receiver], ["Network", widgetNetworkConfig[network].name]]} />
      <p>{guest ? "Log in to build the transfer and check its network fee." : "Build the transfer to review its maximum network fee before signing."}</p>
    </div>
  );
  if (result.kind === "transfer")
    return (
      <div className="si-widget-output">
        <Summary
          rows={[
            ["Amount", result.amount],
            ["Recipient", result.receiver],
            ["Network", widgetNetworkConfig[network].name],
            ...(result.built ? [[
              "Maximum network fee",
              formatUnits(BigInt(result.transaction.gas) * BigInt(result.transaction.maxFeePerGas), 18) + " ETH",
            ] as [string, string]] : []),
          ]}
        />
        <p>
          {result.built
            ? "Sera returned an unsigned transfer. The token, network, recipient and amount match your request."
            : "Enable wallet access on this network, then build the transfer again."}
        </p>
        <details>
          <summary>Server-side API request</summary>
          <Code title="Build transfer">{result.request}</Code>
        </details>
      </div>
    );
  return <PaymentOutput result={result} network={network} />;
}

function loginLabel(session: ReturnType<typeof useWidgetSession>, flow: Flow) {
  if (!session.ready) return "Checking account…";
  if (session.authenticated) return "Ethereum wallet unavailable";
  if (!session.login) return "Login unavailable";
  return { swap: "Log in to swap", transfer: "Log in to transfer", "set-rate": "Log in to place order", accept: "Log in to create link" }[flow];
}

// Allow a draft such as ".5" or "1." while passing complete decimals to invoice validation.
function invoiceDecimal(value: string) {
  return value.replace(/^\./, "0.").replace(/\.$/, "");
}

const draftSchema = z.object({
  expiresAt: z.number(),
  first: z.string(),
  second: z.string(),
  payToken: z.string().optional(),
  expiry: z.enum(expiryChoices).optional(),
  singleUse: z.boolean().optional(),
  payAmount: z.string().max(50).optional(),
  amountSide: z.enum(["receive", "pay"]).optional(),
  advanced: z.boolean().optional(),
  editedPay: z
    .object({ amount: z.string().max(50), key: z.string().max(512) })
    .nullable()
    .optional(),
  amount: z.string().max(50),
  receiver: z.string().max(42).nullable(),
  receiveAmount: z.string().max(50).optional(),
  reference: z.string().max(64),
});

function readDraft(key: string) {
  try {
    const draft = draftSchema.parse(
      JSON.parse(sessionStorage.getItem(key) ?? "null"),
    );
    return draft.expiresAt > Date.now() ? draft : null;
  } catch {
    return null;
  }
}

interface DemoLayoutProps {
  flow: Flow;
  guideLink?: ReactNode;
}

function DemoLayout({
  flow, guideLink, reviewing = false, stepLabel = catalog[flow].demoReview, children,
}: DemoLayoutProps & { reviewing?: boolean; stepLabel?: string; children: ReactNode }) {
  const session = useWidgetSession();
  const workspace = useRef<HTMLDivElement>(null);
  const previousStage = useRef(reviewing);
  useLayoutEffect(() => {
    if (previousStage.current === reviewing) return;
    previousStage.current = reviewing;
    const panel = workspace.current;
    if (!panel) return;
    panel.focus({ preventScroll: true });
    const header = panel.closest(".si-page")?.querySelector(".si-demo-header");
    if (header && panel.getBoundingClientRect().top < header.getBoundingClientRect().bottom) {
      window.scrollTo({ top: 0, behavior: "instant" });
    }
  }, [reviewing]);
  return (
    <section className="si-widget si-guided" aria-label={`${catalog[flow].title} demo`}>
      <DemoIntro flow={flow} reviewing={reviewing} stepLabel={stepLabel} />
      <div ref={workspace} className="si-demo-workspace" role="group" tabIndex={-1}
        aria-label={reviewing ? stepLabel : "Enter details"}>
        {flow === "accept" && session.authenticated && session.walletAddress && (
          <Suspense fallback={<MerchantProfilePlaceholder />}>
            <MerchantProfileHeader key={session.walletAddress.toLowerCase()} />
          </Suspense>
        )}
        {children}
        {session.error && <ErrorNotice>{session.error}</ErrorNotice>}
        {session.ready && session.authenticated && !session.walletAddress && (
          <p className="si-widget-note">You can preview with this account. To continue, sign in with a linked Ethereum wallet.</p>
        )}
        {!session.login && <p className="si-widget-note">Login is unavailable on this instance.</p>}
        {guideLink && <div className="si-demo-tools">{guideLink}</div>}
      </div>
    </section>
  );
}

function WidgetForm({
  flow, tokens, network, guideLink, acceptSearch, sharedForm,
}: DemoLayoutProps & { tokens: WidgetToken[]; network: WidgetNetwork; acceptSearch?: string; sharedForm?: AcceptUrlForm }) {
  const session = useWidgetSession();
  const { walletAddress } = session;
  const queryClient = useQueryClient();
  const [submittedTransfer, setSubmittedTransfer] = useState(
    () => flow === "transfer" && walletAddress ? readTransferGuard(network, walletAddress) : null,
  );
  const signing = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const holdings = useWidgetBalances(network);
  const { hasWalletAccess } = holdings;
  const transferNeedsAccess = flow === "transfer" && holdings.status === "credential-required";

  const draftKey = `sera:widget-login:${flow}:${network}`;
  const [draft] = useState(() => readDraft(draftKey));
  const accepting = flow === "accept";
  const accept = useAcceptDemoForm(network, tokens, accepting ? draft : null, acceptSearch, sharedForm);
  const { reference, expiry, singleUse, advanced, amountSide, payToken: payAddress, payAmount: customerAmount } = accept.form;
  const { pay, rate } = accept;
  const trades = flow === "swap" || flow === "set-rate";
  const [selectedFirst, setFirst] = useState(() => {
    const saved = tokens.find(token => token.address === draft?.first);
    const preferred = flow === "swap" ? tokens.find(token => token.symbol === "USDT") : undefined;
    return (saved ?? preferred ?? tokens[0]).address;
  });
  const [selectedSecond, setSecond] = useState(() => {
    const others = tokens.filter(token => token.address !== selectedFirst);
    const preferred = flow === "swap" ? "MYRT" : flow === "set-rate" ? "EURC" : "XSGD";
    return (others.find(token => token.address === draft?.second) ??
      others.find(token => token.symbol === preferred) ?? others[0] ?? tokens[0]).address;
  });
  const [inputAmount, setAmount] = useState(
    draft?.amount ?? (trades ? "100" : "25"),
  );
  const [receiverOverride, setReceiver] = useState(draft?.receiver ?? null);
  const receiver = receiverOverride ?? "";
  const amount = accepting ? accept.form.receiveAmount : inputAmount;
  const invoiceRequest = useRef<{
    terms: string;
    id: string;
    createdAt: number;
  } | null>(null);
  const [receiveAmount, setReceiveAmount] = useState(
    draft?.receiveAmount ?? "",
  );
  const [error, setError] = useState("");
  const [output, setOutput] = useState<{
    owner: string | null;
    result: WidgetResult;
  } | null>(null);
  const result = output?.owner === walletAddress ? output.result : null;
  const quote = result?.kind === "quote" ? result : undefined;
  const remaining = useQuoteSeconds(quote?.expiresAt);
  const [busy, setBusy] = useState(false);
  const [executionLocked, setExecutionLocked] = useState(false);
  const active = useRef<AbortController | null>(null);
  const first =
    tokens.find((token) => token.address === (accepting ? accept.form.receiveToken : selectedFirst)) ?? tokens[0];
  const second =
    tokens.find(
      (token) =>
        token.address === selectedSecond && token.address !== first.address,
    ) ??
    tokens.find((token) => token.address !== first.address) ??
    first;
  const firstAddress = first.address;
  const secondAddress = second.address;
  const { estimate, retry: retryEstimate } = useSwapEstimate(
    network, first, second, amount, flow === "swap" && !result && !executionLocked,
  );
  const preview = estimate.status === "ready" ? estimate.quote : null;
  const conversion = !!pay && pay.address !== first.address;
  const openAmount = accepting && amount === "" && customerAmount === "";
  const fixedConversion = conversion && !openAmount;
  const amountIssue = accepting ? accept.amountIssue : undefined;
  const largeInvoice = accepting && exceedsDirectCheckoutLimit(amount);
  const acceptTerms = accepting ? JSON.stringify([payAddress, amountSide, amountSide === "pay" ? customerAmount : amount, expiry, singleUse, reference]) : null;

  // A redirected login can unmount the form. Persist guest inputs, never quotes or wallet approvals.
  useEffect(() => {
    if (walletAddress || session.authenticated) return;
    try {
      sessionStorage.setItem(draftKey, JSON.stringify({
        expiresAt: Date.now() + 15 * 60_000, first: firstAddress, second: secondAddress,
        payToken: payAddress, payAmount: customerAmount, amountSide, advanced, amount, receiver: flow === "transfer" ? receiverOverride : null,
        expiry, singleUse, receiveAmount, reference,
      }));
    } catch { /* Storage may be unavailable in a private browser. */ }
  }, [walletAddress, session.authenticated, draftKey, firstAddress, secondAddress, payAddress,
    customerAmount, amountSide, advanced, amount, flow, receiverOverride, expiry, singleUse, receiveAmount, reference]);

  function updateAccept(patch: Partial<AcceptUrlForm>) {
    edit();
    const issue = accept.update(patch);
    if (issue) setError(issue);
  }

  useLayoutEffect(() => {
    setOutput(null);
    setError("");
    setBusy(false);
    if (walletAddress) {
      try {
        sessionStorage.removeItem(draftKey);
      } catch {}
    }
    return () => {
      active.current?.abort();
      active.current = null;
    };
  }, [
    draftKey,
    acceptTerms,
    walletAddress,
    firstAddress,
    secondAddress,
    first.decimals,
    second.decimals,
  ]);

  function edit() {
    setOutput(null);
    setError("");
  }

  function reversePair() {
    if (accepting) {
      if (!pay || pay.address === firstAddress) return;
      updateAccept({
        receiveToken: pay.address,
        payToken: firstAddress,
        receiveAmount: customerAmount,
        payAmount: amount,
        // Until an estimate arrives, keep the entered amount with its token.
        amountSide: !customerAmount && amount ? "pay" : "receive",
      });
      return;
    }
    edit();
    setFirst(secondAddress);
    setSecond(firstAddress);
    if (flow === "set-rate") {
      setAmount(receiveAmount);
      setReceiveAmount(amount);
    }
  }

  let requestedRate: string | null = null;
  if (flow === "set-rate" && amount && receiveAmount) {
    try {
      requestedRate = widgetRate(
        first,
        second,
        widgetAmount(amount, first.decimals).raw,
        widgetAmount(receiveAmount, second.decimals).raw,
      );
    } catch {
      // Leave the live rate blank while either amount is incomplete.
    }
  }

  async function requestReview(refreshAfterExecution = false) {
    if (result?.kind === "payment" || signing.current || submittedTransfer || (executionLocked && !refreshAfterExecution)) return;
    if (active.current) return;
    edit();
    setBusy(true);
    const controller = new AbortController();
    active.current = controller;
    try {
      const accessToken = walletAddress ? await session.getAccessToken?.() : undefined;
      if (controller.signal.aborted) return;
      if (walletAddress && !accessToken) {
        throw new Error("Your session expired. Log out and log in again.");
      }
      let next: WidgetResult;
      if (flow === "swap") {
        // The automatic estimate is public. Only a fresh quote for this wallet
        // can carry a signing payload into the review screen.
        const quote = !walletAddress && preview && preview.expiresAt > Date.now()
          ? preview
          : await getWidgetQuote(network, walletAddress, accessToken ?? undefined,
              first, second, swapAmount(amount, first), controller.signal);
        next = {
          kind: "quote",
          review: quote.review,
          rate: widgetRate(first, second, BigInt(quote.spend), BigInt(quote.minimum)),
          spends: `${formatUnits(BigInt(quote.spend), first.decimals)} ${first.symbol}`,
          minimum: `${formatUnits(BigInt(quote.minimum), second.decimals)} ${second.symbol}`,
          expiresAt: quote.expiresAt,
        };
      } else if (flow === "set-rate") {
        const units = widgetAmount(amount, first.decimals);
        const order = await getWidgetOrder(
          network,
          walletAddress,
          accessToken ?? undefined,
          first,
          second,
          units.amount,
          receiveAmount,
          controller.signal,
        );
        next = {
          kind: "order",
          order: walletAddress ? order : null,
          spends: `${formatUnits(BigInt(order.from_amount), first.decimals)} ${first.symbol}`,
          receives: `${formatUnits(BigInt(order.to_amount), second.decimals)} ${second.symbol}`,
          rate: widgetRate(
            first,
            second,
            BigInt(order.from_amount),
            BigInt(order.to_amount),
          ),
          adjusted:
            BigInt(order.from_amount) !== units.raw ||
            BigInt(order.to_amount) !==
              widgetAmount(receiveAmount, second.decimals).raw,
        };
      } else if (flow === "accept") {
        if (payAddress && !pay)
          throw new Error(
            "Choose a listed token or let the customer choose at checkout.",
          );
        const receiveUnits = amount === "" ? undefined : widgetAmount(invoiceDecimal(amount), Math.min(6, first.decimals));
        if (receiveUnits && !amountStringSchema.safeParse(receiveUnits.amount).success) throw new Error("Use up to 18 whole digits and 6 decimal places for the invoice amount.");
        if (fixedConversion && (!receiveUnits || !customerAmount || rate.isError || !rate.data)) {
          throw new Error("A fixed amount requires a current conversion rate. Retry the rate or clear both amounts.");
        }
        if (pay && !conversion && largeInvoice) throw new Error(directCheckoutLimitMessage);
        if (
          [first, ...(pay ? [pay] : [])].some(
            (selected) =>
              tokens.filter(
                (token) =>
                  token.symbol.toUpperCase() === selected.symbol.toUpperCase(),
              ).length !== 1,
          )
        ) {
          throw new Error(
            "This ticker identifies multiple contracts. Choose an unambiguous token.",
          );
        }
        const paymentAmount = customerAmount === "" ? undefined : invoiceDecimal(customerAmount);
        if (pay && paymentAmount !== undefined) {
          const payUnits = widgetAmount(
            paymentAmount,
            Math.min(pay.decimals, 6),
          );
          if (!amountStringSchema.safeParse(payUnits.amount).success) throw new Error("Use up to 18 whole digits and 6 decimal places for the customer amount.");
          if (
            conversion &&
            widgetAmount(payUnits.amount, pay.decimals).raw <
              BigInt(pay.min_trade_amount_raw)
          ) {
            throw new Error(
              `The minimum conversion is ${formatUnits(BigInt(pay.min_trade_amount_raw), pay.decimals)} ${pay.symbol}.`,
            );
          }
        }
        const receives = receiveUnits ? `${receiveUnits.amount} ${first.symbol}` : `${first.symbol} · ${conversion ? "Amount quoted at checkout" : "Customer enters the amount"}`;
        const pays = pay && paymentAmount !== undefined ? `${conversion ? "≈ " : ""}${paymentAmount} ${pay.symbol}`
          : pay ? `${pay.symbol} suggested` : "Any coins";
        if (!walletAddress || !accessToken) {
          setOutput({ owner: null, result: { kind: "payment-details", receives, pays, expiry, singleUse, reference: reference.trim() } });
          return;
        }
        const terms = JSON.stringify([
          network,
          walletAddress,
          first.address,
          receiveUnits?.amount,
          expiry,
          singleUse,
          payAddress,
          paymentAmount,
          reference.trim(),
        ]);
        if (!invoiceRequest.current) {
          try {
            invoiceRequest.current = JSON.parse(
              sessionStorage.getItem(invoiceStorageKey) ?? "null",
            );
          } catch {}
        }
        const issuedAt = invoiceRequest.current?.createdAt;
        const deadline = issuedAt && linkExpiresAt(expiry, issuedAt);
        if (
          invoiceRequest.current?.terms !== terms ||
          !Number.isSafeInteger(issuedAt) ||
          (deadline !== undefined && deadline <= Date.now()) ||
          !z.string().uuid().safeParse(invoiceRequest.current.id).success
        ) {
          invoiceRequest.current = {
            terms,
            id: crypto.randomUUID(),
            createdAt: Date.now(),
          };
          try {
            sessionStorage.setItem(
              invoiceStorageKey,
              JSON.stringify(invoiceRequest.current),
            );
          } catch {}
        }
        const expiresAt = linkExpiresAt(
          expiry,
          invoiceRequest.current.createdAt,
        );
        const pendingId = invoiceRequest.current.id;
        next = {
          kind: "payment",
          expiresAt,
          singleUse,
          receives,
          pays,
          ...await createDemoInvoice({
            network,
            coin: first,
            amount: receiveUnits?.amount,
            reference,
            owner: walletAddress,
            accessToken,
            requestId: pendingId,
            expiresAt,
            singleUse,
            signal: controller.signal,
            payment: pay ? { coin: pay, amount: paymentAmount, quotedInput: rate.data?.payAmount } : undefined,
          }),
        };
        // Keep the retry ID until the server has acknowledged the request. A new form can then issue identical terms independently.
        if (!controller.signal.aborted && invoiceRequest.current?.id === pendingId) {
          invoiceRequest.current = null;
          try {
            if (JSON.parse(sessionStorage.getItem(invoiceStorageKey) ?? "null")?.id === pendingId) {
              sessionStorage.removeItem(invoiceStorageKey);
            }
          } catch { /* The issued request is already in the merchant's QR list. */ }
        }
      } else {
        const units = widgetAmount(amount, first.decimals);
        const address = widgetReceiver(receiver);
        if (!walletAddress || !accessToken || transferNeedsAccess) {
          setOutput({ owner: walletAddress, result: { kind: "transfer-details", amount: `${units.amount} ${first.symbol}`, receiver: address } });
          return;
        }
        const available = holdings.balances.get(first.address);
        if (available !== undefined && available < units.raw) {
          throw new Error(`Your wallet has ${formatUnits(available, first.decimals)} ${first.symbol} available.`);
        }
        const transfer = await prepareTransfer(
          network,
          first,
          units.amount,
          address,
          walletAddress,
          accessToken,
          controller.signal,
        );
        next = {
          kind: "transfer",
          receiver: address,
          amount: `${units.amount} ${first.symbol}`,
          ...transfer,
        };
      }
      if (next.kind === "payment" && walletAddress) {
        void queryClient.invalidateQueries({ queryKey: historyQueryKey("accept", network, walletAddress) });
        void queryClient.invalidateQueries({ queryKey: qrRequestsKey(network, walletAddress) });
      }
      if (!controller.signal.aborted)
        setOutput({ owner: walletAddress, result: next });
    } catch (failure) {
      if (!controller.signal.aborted) {
        const message =
          failure instanceof Error &&
          !["ZodError", "TypeError", "TimeoutError"].includes(failure.name)
            ? failure.message
            : "The Sera preview is unavailable. Try again.";
        setError(message);
      }
    } finally {
      if (!controller.signal.aborted) setBusy(false);
      if (active.current === controller) active.current = null;
    }
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (flow === "swap" && (!preview || preview.expiresAt <= Date.now())) return;
    if (amountIssue || result?.kind === "order" || (quote?.review && remaining > 0)) return;
    return requestReview();
  }

  async function sendReviewedTransfer() {
    if (result?.kind !== "transfer" || !result.built || !walletAddress || signing.current || submittedTransfer) return;
    if (!session.getWalletProvider) {
      setError("Connect the wallet that owns this transfer to sign it.");
      return;
    }
    signing.current = true;
    setBusy(true);
    setError("");
    let signed: BrowserTransfer | null = null;
    let attemptId: string | undefined;
    try {
      attemptId = crypto.randomUUID();
      const bearer = await session.getAccessToken?.();
      if (!bearer) throw new Error("Your session expired. Log in again.");
      const provider = await session.getWalletProvider(widgetNetworkConfig[network].chainId);
      const record = (hash: string, accepted: boolean) => {
        const next = { hash, attemptId, accepted, amount: result.amount, receiver: result.receiver,
          token: result.transaction.to, at: signed?.at ?? new Date().toISOString() };
        if (!saveTransferGuard(network, walletAddress, next) && !accepted) {
          throw new Error("The transfer was not sent. Enable browser storage before trying again.");
        }
        signed = next;
        rememberTransfer(network, walletAddress, next, next.at);
        void queryClient.invalidateQueries({ queryKey: historyQueryKey("transfer", network, walletAddress) });
        if (mounted.current) setSubmittedTransfer(next);
      };
      const hash = await signAndSubmitSeraTransaction({
        network,
        kind: "transfer",
        transaction: result.transaction,
        owner: walletAddress,
        bearer,
        provider,
        onSigned: (hash) => {
          if (!mounted.current) throw new Error("The transfer review has closed.");
          record(hash, false);
        },
      });
      record(hash, true);
    } catch (failure) {
      if (failure instanceof TransferNotSubmittedError && attemptId) {
        discardRejectedTransfer(network, walletAddress, failure.hash, attemptId);
        void queryClient.invalidateQueries({ queryKey: historyQueryKey("transfer", network, walletAddress) });
        if (failure.walletAccessRequired) {
          const balanceKey = ["widget-balances", network, walletAddress.toLowerCase()];
          await queryClient.cancelQueries({ queryKey: balanceKey });
          queryClient.setQueryData(balanceKey, null);
        }
        if (mounted.current) {
          setSubmittedTransfer(readTransferGuard(network, walletAddress));
          setOutput(failure.walletAccessRequired ? { owner: walletAddress, result: {
            kind: "transfer-details", amount: result.amount, receiver: result.receiver,
          } } : null);
          setError(failure.message);
        }
      } else if (!signed && mounted.current) {
        setError(failure instanceof Error ? failure.message : "The transfer could not be signed.");
      }
    } finally {
      signing.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  if (flow === "transfer" && submittedTransfer) {
    return (
      <DemoLayout flow={flow} guideLink={guideLink} reviewing stepLabel="Transfer status">
      <div className="si-widget-output" aria-live="polite">
        <strong>{submittedTransfer.accepted ? "Transfer submitted" : busy ? "Submitting transfer…" : "Submission unconfirmed"}</strong>
        <Summary rows={[
          ["Network", widgetNetworkConfig[network].name], ["Amount", submittedTransfer.amount],
          ["Recipient", submittedTransfer.receiver], ["Transaction hash", submittedTransfer.hash],
        ]} />
        <p>Verify receipt in the receiving wallet before sending again.</p>
        <button type="button" className="si-button" disabled={busy} onClick={() => {
          if (walletAddress) {
            clearTransferGuard(network, walletAddress);
          }
          setSubmittedTransfer(null);
          setReceiver("");
          setAmount("");
          edit();
        }}>Start another transfer</button>
      </div>
      </DemoLayout>
    );
  }

  const reviewing = !!result || executionLocked;
  let stepLabel: string | undefined;
  if (result?.kind === "payment") stepLabel = "Payment link";
  if (executionLocked && flow === "swap") stepLabel = "Swap status";
  if (executionLocked && flow === "set-rate") stepLabel = "Order status";
  const reverseButton = (
    <button
      type="button"
      className="si-widget-flip"
      aria-label="Reverse token pair"
      title={accepting && !pay ? "Choose a customer payment token to switch sides" : "Reverse token pair"}
      disabled={accepting && !pay}
      onClick={reversePair}
    >
      <ArrowDownUp size={16} aria-hidden="true" />
    </button>
  );
  return (
    <DemoLayout flow={flow} guideLink={guideLink} reviewing={reviewing} stepLabel={stepLabel}>
      {result?.kind !== "payment" && <WalletBalanceNotice holdings={holdings} explainAccess />}
      {!reviewing && <form onSubmit={handleSubmit}>
        <fieldset className="si-widget-fields" disabled={busy || executionLocked}>
          <div className="si-widget-field">
            <TokenFieldLabel
              htmlFor="widget-amount"
              token={first}
              holdings={holdings}
              showVault={flow === "set-rate"}
            >
              {flow === "accept" ? "I receive" : "You send"}
            </TokenFieldLabel>
            <div className="si-widget-amount serapay-payment-field">
              <TokenPicker
                id="widget-token"
                holdings={holdings}
                fundedFirst={flow === "transfer"}
                showVault={flow === "set-rate"}
                label={flow === "accept" ? "Receive token" : "Send token"}
                token={first}
                onChange={(address) => {
                  if (accepting) updateAccept({ receiveToken: address, amountSide: "receive" });
                  else if (trades && address === secondAddress) reversePair();
                  else {
                    edit();
                    setFirst(address);
                  }
                }}
                tokens={tokens}
                disabled={busy}
              />
              <input
                id="widget-amount"
                aria-invalid={(amountIssue && amountSide === "receive") || estimate.status === "invalid" ? true : undefined}
                aria-describedby={estimate.status === "invalid" ? "swap-estimate-issue" : amountIssue && amountSide === "receive" ? "accept-amount-issue" : openAmount ? "accept-open-amount" : undefined}
                value={amount}
                onChange={(event) => {
                  const value = event.target.value;
                  if (accepting) {
                    if (isAcceptAmountDraft(value, first.decimals)) updateAccept({ receiveAmount: value, amountSide: "receive" });
                  } else {
                    edit();
                    setAmount(value);
                  }
                }}
                inputMode="decimal"
                placeholder={accepting ? "0" : "0.00"}
                maxLength={50}
                required={!accepting || fixedConversion}
              />
            </div>
          </div>
          {flow === "accept" && (
            <div className="si-widget-field si-widget-second">
              {reverseButton}
              <TokenFieldLabel
                htmlFor="accept-pay-token"
                token={pay}
                holdings={holdings}
              >
                Customer pays
              </TokenFieldLabel>
              <div className={`si-widget-amount serapay-payment-field${pay ? "" : " si-customer-choice"}`}>
                <TokenPicker
                  id="accept-pay-token"
                  holdings={holdings}
                  label="Customer payment token"
                  token={pay ?? null}
                  tokens={tokens}
                  allowAny
                  onChange={(address) => updateAccept({ payToken: address, amountSide: "receive" })}
                  disabled={busy}
                />
                {!pay ? (
                  <span className="si-checkout-amount">At checkout</span>
                ) : fixedConversion && amountSide === "receive" && rate.isPending && !rate.data ? (
                  <span
                    className="si-skeleton si-rate-loading"
                    role="status"
                    aria-label="Loading payment estimate"
                  />
                ) : (
                  <input
                    aria-invalid={amountIssue && amountSide === "pay" ? true : undefined}
                    aria-describedby={amountIssue && amountSide === "pay" ? "accept-amount-issue" : undefined}
                    aria-label={
                      conversion
                        ? "Estimated customer payment amount"
                        : "Customer payment amount"
                    }
                    value={customerAmount}
                    onChange={(event) => {
                      const value = event.target.value;
                      if (isAcceptAmountDraft(value, pay.decimals)) {
                        updateAccept(conversion ? { payAmount: value, amountSide: "pay" } : { receiveAmount: value });
                      }
                    }}
                    inputMode="decimal"
                    placeholder="0.00"
                    maxLength={50}
                    required={fixedConversion}
                  />
                )}
              </div>
              {openAmount && <span id="accept-open-amount" className="sr-only">Leave the amount empty to let the customer enter it at checkout.</span>}
              {amountIssue && <p id="accept-amount-issue" role="status" className="si-widget-error">{amountIssue}</p>}
              {largeInvoice && <p role="status" className="mt-2 text-sm text-amber-800">{pay && !conversion ? directCheckoutLimitMessage : "This amount requires a different Sera-supported token and an available conversion quote."}</p>}
              {fixedConversion && !amountIssue &&
                (rate.isError ? (
                  <div role="status">
                    <p className="si-widget-error">{getSeraPublicErrorCode(rate.error) === "no_liquidity"
                      ? `Sera can’t quote ${pay?.symbol} to ${first.symbol} for this amount. Choose another payment token or Any coins.`
                      : rate.error.message}</p>
                    <button className="si-button" type="button" onClick={() => void rate.refetch()}>
                      Retry estimate
                    </button>
                  </div>
                ) : rate.data && amount && customerAmount ? (
                  <p className="si-widget-rate">Estimate includes the network fee. The customer reviews a fresh quote at checkout.</p>
                ) : null)}
            </div>
          )}
          {trades && (
            <div className="si-widget-field si-widget-second">
              {reverseButton}
              <TokenFieldLabel
                token={second}
                holdings={holdings}
                showVault={flow === "set-rate"}
                htmlFor={
                  flow === "set-rate"
                    ? "widget-receive-amount"
                    : "widget-destination-token"
                }
              >
                You receive
              </TokenFieldLabel>
              <div className="si-widget-amount serapay-payment-field">
                <TokenPicker
                  id="widget-destination-token"
                  holdings={holdings}
                  showVault={flow === "set-rate"}
                  label="Receive token"
                  token={second}
                  onChange={(address) => {
                    if (address === firstAddress) reversePair();
                    else {
                      edit();
                      setSecond(address);
                    }
                  }}
                  tokens={tokens}
                  disabled={busy}
                />
                {flow === "set-rate" ? (
                  <input
                    id="widget-receive-amount"
                    value={receiveAmount}
                    onChange={(event) => {
                      edit();
                      setReceiveAmount(event.target.value);
                    }}
                    inputMode="decimal"
                    placeholder="0.00"
                    maxLength={50}
                    required
                  />
                ) : estimate.status === "loading" ? (
                  <span className="si-skeleton si-rate-loading" role="status" aria-label="Updating swap quote" />
                ) : (
                  <output className="si-quote-amount" aria-label="Estimated minimum received">
                    {preview ? formatUnits(BigInt(preview.minimum), second.decimals) : "—"}
                  </output>
                )}
              </div>
            </div>
          )}
          {flow === "swap" && (preview || estimate.status === "invalid" || estimate.status === "error") && (
            <div aria-live="polite">
              {preview && <p className="si-widget-rate">Minimum rate · {widgetRate(first, second, BigInt(preview.spend), BigInt(preview.minimum))}</p>}
              {estimate.status === "invalid" && <p className="si-widget-note" id="swap-estimate-issue">{estimate.message}</p>}
              {estimate.status === "error" && <div className="si-widget-retry">
                <p className="si-widget-note">{estimate.message}</p>
                <button type="button" className="si-button" onClick={retryEstimate}>Retry quote</button>
              </div>}
            </div>
          )}
          {flow === "set-rate" && (
            <p className="si-widget-rate">
              {requestedRate ?? "Enter both amounts to see your rate."}
            </p>
          )}
          {flow === "transfer" && (
            <label className="si-widget-field">
              <span className="si-field-label">Recipient wallet</span>
              <input
                value={receiver}
                onChange={(event) => {
                  edit();
                  setReceiver(event.target.value);
                }}
                placeholder="0x…"
                autoComplete="off"
                spellCheck={false}
                maxLength={42}
                required
              />
            </label>
          )}
          {flow === "accept" && (
            <AcceptLinkOptions
              expiry={expiry}
              singleUse={singleUse}
              reference={reference}
              advanced={advanced}
              onAdvanced={(open) => updateAccept({ advanced: open })}
              onExpiry={(value) => updateAccept({ expiry: value })}
              onSingleUse={(value) => updateAccept({ singleUse: value })}
              onReference={(value) => updateAccept({ reference: value })}
            />
          )}
          <button
            className="si-button si-primary si-widget-submit serapay-action-primary serapay-shine-button"
            type="submit"
            disabled={busy || (flow === "swap" && !preview) || !!amountIssue || (!!pay && !conversion && largeInvoice) || (fixedConversion && (!rate.data || rate.isError || !amount || !customerAmount))}
          >
            {busy && <LoaderCircle size={17} className="si-widget-spin" aria-hidden="true" />}
            {busy ? flow === "swap" ? "Preparing review…" : flow === "set-rate" ? "Preparing preview…" : "Reviewing…"
              : !walletAddress && flow === "accept" ? "Preview payment link" : actionText[flow]}
          </button>
        </fieldset>
      </form>}
      {error && <ErrorNotice>{error}</ErrorNotice>}
      {result && !executionLocked && (
        <WidgetOutput
          key={result.kind === "quote" ? result.expiresAt : result.kind}
          result={result}
          network={network}
          remaining={remaining}
          guest={!walletAddress}
        />
      )}
      {result && !walletAddress && (
        <button type="button" className="si-button si-primary si-widget-submit"
          disabled={!session.ready || session.authenticated || !session.login} onClick={() => session.login?.()}>
          <LogIn size={17} aria-hidden="true" />{loginLabel(session, flow)}
        </button>
      )}
      {walletAddress && result?.kind === "transfer-details" && (
        <button type="button" className="si-button si-primary si-widget-submit"
          disabled={busy || (transferNeedsAccess && (!holdings.enableAccess || holdings.enabling))}
          onClick={() => transferNeedsAccess ? void holdings.enableAccess?.() : void requestReview()}>
          {transferNeedsAccess ? holdings.enabling ? "Waiting for wallet…" : "Enable wallet access" : "Build transfer"}
        </button>
      )}
      {result?.kind === "transfer" && result.built && (
        <button type="button" className="si-button si-primary si-widget-submit" disabled={busy}
          onClick={() => void sendReviewedTransfer()}>
          {busy ? "Waiting for wallet…" : `Sign and send on ${widgetNetworkConfig[network].name}`}
        </button>
      )}
      {((result?.kind === "transfer" && !result.built) || (quote && !quote.review && (walletAddress || !remaining))) && (
        <button type="button" className="si-button si-primary si-widget-submit"
          disabled={busy || (transferNeedsAccess && (!holdings.enableAccess || holdings.enabling))}
          onClick={() => transferNeedsAccess ? void holdings.enableAccess?.() : void requestReview()}>
          {transferNeedsAccess ? "Enable wallet access" : flow === "transfer" ? "Build transfer" : "Refresh quote"}
        </button>
      )}
      {flow === "swap" && walletAddress && (
        <SwapExecution network={network} owner={walletAddress} review={quote?.review ?? null}
          canSign={!!session.getWalletProvider && (!quote?.review || swapApprovalAmount(quote.review) === null || hasWalletAccess !== false)}
          hasWalletAccess={hasWalletAccess} onEnableAccess={holdings.enableAccess} enablingAccess={holdings.enabling}
          walletBalance={holdings.balances.get(first.address)}
          onRefresh={() => void requestReview(true)} onReset={edit} onLockChange={setExecutionLocked} />
      )}
      {flow === "set-rate" && walletAddress && (
        <SetRateExecution network={network} owner={walletAddress} order={result?.kind === "order" ? result.order : null}
          hasWalletAccess={hasWalletAccess} onEnableAccess={holdings.enableAccess} enablingAccess={holdings.enabling}
          send={first} receive={second} onLockChange={setExecutionLocked} onReset={edit} />
      )}
      {result && result.kind !== "payment" && (result.kind !== "order" || !walletAddress) && !executionLocked && (
        <button type="button" className="si-button si-edit-details" disabled={busy} onClick={edit}>
          Edit details
        </button>
      )}
      {result?.kind === "payment" && (
        <button type="button" className="si-button si-edit-details" onClick={() => {
          invoiceRequest.current = null;
          try { sessionStorage.removeItem(invoiceStorageKey); } catch {}
          updateAccept({ reference: "" });
        }}>Start another invoice</button>
      )}
    </DemoLayout>
  );
}

export function IntegrationWidget({
  flow, network, guideLink, acceptSearch,
}: DemoLayoutProps & { network: WidgetNetwork; acceptSearch?: string }) {
  const registry = useQuery(widgetTokenQuery(network));
  const session = useWidgetSession();
  const layout = { flow, guideLink };
  const needsPair = flow === "swap" || flow === "set-rate";
  if (registry.data && registry.data.length >= (needsPair ? 2 : 1)) {
    const preset = acceptSearch === undefined ? null : readAcceptParams(new URLSearchParams(acceptSearch), registry.data);
    if (preset?.status === "invalid" && acceptSearch !== undefined) {
      return (
        <DemoLayout {...layout}>
          <ErrorNotice>{preset.message}</ErrorNotice>
          <button className="si-button" type="button" onClick={() => {
            replaceAcceptSearch(acceptSearch, clearAcceptParams(new URLSearchParams(acceptSearch)));
          }}>Clear link settings</button>
        </DemoLayout>
      );
    }
    return (
      <WidgetForm acceptSearch={acceptSearch} sharedForm={preset?.status === "valid" ? preset.form : undefined} key={`${flow}:${network}:${session.walletAddress ?? "guest"}`}
        {...layout} tokens={registry.data} network={network} />
    );
  }
  return (
    <DemoLayout {...layout}>
      {registry.data ? (
        <ErrorNotice>{needsPair ? "No token pair is available on this network." : "No token is available on this network."}</ErrorNotice>
      ) : registry.isError && !registry.isFetching ? (
        <div className="si-widget-retry">
          <ErrorNotice>The token list for {widgetNetworkConfig[network].name} is unavailable.</ErrorNotice>
          <button type="button" className="si-button" onClick={() => void registry.refetch()}>
            Retry
          </button>
        </div>
      ) : <WidgetSkeleton flow={flow} />}
    </DemoLayout>
  );
}
