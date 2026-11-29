import { readFileSync } from "node:fs";
import { basename } from "node:path";
import type { Plugin } from "vite";
import { createGuides } from "../client/src/pages/integrations/guides/definitions";
import { STEP_COUNT } from "../client/src/pages/swap-guide/sections";
import { countChecks, TESTNET_CHECKS } from "../client/src/pages/swap-guide/content/checklists";

// The browser guide imports this example with Vite's ?raw loader. The config
// runs in Node and reads the same source before rendering the landing HTML.
const qrSource = readFileSync(new URL("../client/src/pages/integrations/PaymentQrCode.tsx", import.meta.url), "utf8");
const guides = createGuides(qrSource);
const stats = new Map(Object.entries(guides).map(([flow, guide]) =>
  [flow, { steps: guide.steps.length, checks: countChecks(guide.checklist) }] as const,
));
stats.set("swap", { steps: STEP_COUNT, checks: countChecks(TESTNET_CHECKS) });

export function renderLandingGuideStats(html: string): string {
  return html.replace(/\{\{([\w-]+)\.(\w+)\}\}/g, (token, flow: string, metric: string) => {
    const guide = stats.get(flow);
    if (!guide || (metric !== "steps" && metric !== "checks")) {
      throw new Error(`Unknown guide statistic ${token} in landing.html`);
    }
    return String(guide[metric]);
  });
}

export function landingGuideStats(): Plugin {
  return {
    name: "sera-landing-guide-stats",
    transformIndexHtml(html, context) {
      if (basename(context.filename) === "landing.html") return renderLandingGuideStats(html);
    },
  };
}
