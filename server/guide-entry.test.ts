import React, { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Router } from "wouter";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  widgetFlows,
  widgetDemoPath,
  type WidgetFlow,
  type WidgetNetwork,
} from "../shared/integration-widget";
import { DemoNavigationProvider } from "../client/src/pages/integrations/DemoNavigation";
import { IntegrationNav } from "../client/src/pages/integrations/DemoHeader";
import IntegrationGuide from "../client/src/pages/integrations/IntegrationGuide";
import SwapGuide from "../client/src/pages/swap-guide";
import { WidgetNetworkProvider } from "../client/src/pages/integrations/DemoNetwork";
import { buildIntegrationPrompt } from "../client/src/pages/integrations/guides/ai-prompt";
import { guideExamples } from "../client/src/pages/integrations/guides/visual-examples";
import { WALLET_SIGNING } from "../client/src/pages/integrations/guides/shared";
import { buildSwapPrompt } from "../client/src/pages/swap-guide/content/ai-prompts";

vi.mock("../client/src/pages/integrations/WidgetSession", () => ({
  useWidgetSession: () => ({ ready: true, authenticated: false }),
}));

// Vitest renders these pages without the browser's React JSX plugin.
beforeAll(() => vi.stubGlobal("React", React));
afterAll(() => vi.unstubAllGlobals());

const workflowTerms: Record<WidgetFlow, string[]> = {
  swap: ["/swap/quote", "/swap", "minOutputAmount", "maxInputAmount"],
  transfer: ["/transfer/send", "raw_tx", "receipt"],
  "set-rate": ["/orders/preview", "Vault", "fill"],
  accept: ["single-use", "expiry", "pay_more", "receiv"],
};

function renderPage(node: React.ReactNode, network: WidgetNetwork, hostname: string, search: string) {
  return renderToStaticMarkup(
    createElement(Router, {
      ssrPath: "/",
      ssrSearch: "network=" + network + (search ? "&" + search : ""),
      children: createElement(DemoNavigationProvider, {
        hostname, search,
        children: createElement(WidgetNetworkProvider, {
          value: { network, preferred: network, selectNetwork: () => {} },
          children: node,
        }),
      }),
    }),
  );
}

function renderGuide(flow: WidgetFlow, network: WidgetNetwork, hostname = "localhost", search = "") {
  const guide = flow === "swap" ? createElement(SwapGuide) : createElement(IntegrationGuide, { flow });
  return renderPage(guide, network, hostname, search);
}

describe.each(widgetFlows)("%s guide entry", (flow) => {
  it("offers only public guide navigation on the unflagged production guide", () => {
    const html = renderGuide(flow, "live", "pay.sera.cx");
    for (const name of widgetFlows) expect(html).toContain(`href="/${name}/guide?network=live"`);
    expect(html).not.toContain("Open demo");
    expect(html).not.toContain(`href="${widgetDemoPath(flow, "live")}"`);
  });

  it("keeps the requested access when navigating among production demos and guides", () => {
    const search = "testing=1&reference=merchant-only";
    const guide = renderGuide(flow, "sepolia", "pay.sera.cx", search);
    expect(guide).toContain(`href="/${flow}?network=sepolia&amp;testing=1"`);
    const nav = renderPage(createElement(IntegrationNav, { flow }), "sepolia", "pay.sera.cx", search);
    for (const name of widgetFlows) {
      expect(guide).toContain(`href="/${name}/guide?network=sepolia&amp;testing=1"`);
      expect(nav).toContain(`href="/${name}?network=sepolia&amp;testing=1"`);
    }
    expect(guide).not.toContain("merchant-only");
    expect(nav).not.toContain("merchant-only");
  });

  it("links between localhost demos without asking for the testing parameter", () => {
    const nav = renderPage(createElement(IntegrationNav, { flow }), "live", "localhost", "");
    for (const name of widgetFlows) expect(nav).toContain(`href="/${name}?network=live"`);
    expect(nav).not.toContain("testing=");
  });

  it.each(["sepolia", "live"] as const)(
    "offers the standalone %s prompt before manual instructions",
    (network) => {
      const html = renderGuide(flow, network);
      const ai = html.indexOf('id="ai"');
      const hero = html.slice(0, ai).match(/<header class="si-guide-hero">([\s\S]*?)<\/header>/)?.[1];
      expect(hero).toContain(`href="${widgetDemoPath(flow, network)}"`);
      expect(hero).toContain("Open demo");
      expect(html.match(/class="[^"]*\bsi-guide-demo-link\b[^"]*"/g)).toHaveLength(1);
      if (flow !== "swap") {
        const example = guideExamples[flow];
        const step = html.split(`id="${example.stepId}"`)[1]?.split("</section>")[0];
        expect(step).toContain('class="si-worked-example"');
        expect(step?.match(/type="radio"/g)).toHaveLength(example.cases.length);
        expect(html.match(/class="si-flow-overview"/g)).toHaveLength(1);
      }
      const manual = html.indexOf('id="manual"');
      const overview = html.indexOf(
        flow === "swap" ? 'id="how"' : 'id="overview"',
      );
      expect(ai).toBeGreaterThanOrEqual(0);
      expect(manual).toBeGreaterThan(ai);
      expect(overview).toBeGreaterThan(manual);
      const entry = html.slice(ai, manual);
      expect(entry).toContain("Copy integration prompt");
      expect(entry).toContain('href="#manual"');

      const signing = html.match(/<section\b[^>]*\bid="api-key-signing"[^>]*>([\s\S]*?)<\/section>/);
      expect(signing?.index ?? -1).toBeGreaterThan(manual);
      expect(html).toContain('href="#api-key-signing"');
      expect(signing?.[1]).toContain("ManageApiKey");
      expect(signing?.[1]).toContain("/api-keys");
      expect(signing?.[1]).toContain("<dt>Public</dt>");
      expect(signing?.[1]).toContain("<dt>Wallet action</dt>");
      expect(signing?.[1]).toContain("<dt>Wallet API key</dt>");

      expect(html).toContain('href="#transactions"');
      expect(html).toContain('id="transactions"');
      expect(html).not.toContain("Contract addresses (Ethereum mainnet)");
      const prompt =
        flow === "swap"
          ? buildSwapPrompt(network)
          : buildIntegrationPrompt(flow, network);
      const exactPreview = renderToStaticMarkup(
        createElement(React.Fragment, null, prompt),
      );
      expect(entry).toContain(exactPreview);
      expect(html).not.toMatch(/\/api\/integration-demo|server\/clob-wallet-session|readWalletClobCredential|setWalletClobSession/);

      expect(prompt).toContain("https://api.testnet.sera.cx/api/v1");
      expect(prompt).toContain("11155111");
      for (const target of [prompt, signing?.[1]]) {
        expect(target).toContain("10 active API keys");
        expect(target).toContain("two gas-free signatures");
        expect(target).toContain("action=revoke_all");
        expect(target).toContain("POST /api-keys/revoke-all");
        expect(target).toContain("retry only creation");
        expect(target).toContain("Never revoke a key automatically");
        expect(target).toContain("fresh signature");
      }
      expect(prompt).toContain("Transaction history");
      expect(prompt).toContain("Retry reads only");
      const historySource = { swap: "type=swap", "set-rate": "type=limit",
        transfer: "no direct-transfer history", accept: "no merchant Sera API key" }[flow];
      expect(prompt).toContain(historySource);
      expect(html.slice(html.indexOf('id="transactions"'))).toContain(historySource);
      const publicStep = {
        swap: "get a live estimate",
        transfer: "review the amount",
        "set-rate": "preview a price",
        accept: "anyone with an issued link",
      }[flow];
      expect(signing?.[1].toLowerCase()).toContain(publicStep);
      expect(prompt.toLowerCase()).toContain(publicStep);
      for (const term of ["ManageApiKey", "/system/time", "/api-keys/list", "/api-keys/revoke", "Never revoke a key automatically", "HttpOnly"]) {
        expect(prompt).toContain(term);
      }
      for (const text of [prompt, WALLET_SIGNING]) {
        expect(text).toContain("eth_signTypedData_v4");
        expect(text).toContain("[owner, serializedTypedData]");
        expect(text).toContain("types.EIP712Domain");
      }
      expect(prompt).toContain("Sepolia and Live");
      expect(prompt).toContain("switch or reload");
      expect(prompt).toMatch(/https:\/\/docs(?:\.testnet)?\.sera\.cx\//);
      for (const term of workflowTerms[flow]) {
        expect(prompt.toLowerCase()).toContain(term.toLowerCase());
      }
      if (network === "live") {
        expect(prompt).toContain("https://api.sera.cx/api/v1");
      }
    },
  );
});
