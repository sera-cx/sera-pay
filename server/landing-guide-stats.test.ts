import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { guides } from "../client/src/pages/integrations/guides";
import { SECTIONS } from "../client/src/pages/swap-guide/sections";
import { TESTNET_CHECKS } from "../client/src/pages/swap-guide/content/checklists";
import { renderLandingGuideStats } from "../scripts/landing-guide-stats";

describe("homepage guide statistics", () => {
  it("renders each card's current guide steps and Sepolia checklist items", () => {
    const template = readFileSync(new URL("../client/landing.html", import.meta.url), "utf8");
    const html = renderLandingGuideStats(template);
    const source = {
      ...guides,
      swap: { steps: SECTIONS.filter(section => section.step), checklist: TESTNET_CHECKS },
    };
    for (const [flow, guide] of Object.entries(source)) {
      const card = template.match(new RegExp(`<a\\b[^>]*href="/${flow}/guide"[^>]*>[\\s\\S]*?</a>`, "g"))
        ?.find(link => link.includes(`{{${flow}.steps}}`));
      expect(card, flow).toContain(`{{${flow}.checks}}`);
      expect(html).toContain(renderLandingGuideStats(card!));
      expect(renderLandingGuideStats(`{{${flow}.steps}}/{{${flow}.checks}}`)).toBe(
        `${guide.steps.length}/${guide.checklist.flatMap(group => group.items).length}`,
      );
    }
    expect(html).not.toMatch(/\{\{[\w-]+\.\w+\}\}/);
  });

  it("opens Accept from each demo link and the installed app", () => {
    const html = readFileSync(new URL("../client/landing.html", import.meta.url), "utf8");
    const links = [...html.matchAll(/<a\b[^>]*href="([^"]+)"[^>]*>\s*(?:Try|Open) the demo\s*<\/a>/g)];
    expect(links.map(link => link[1])).toEqual(["/accept", "/accept", "/accept"]);
    const manifest = JSON.parse(readFileSync(new URL("../client/public/manifest.json", import.meta.url), "utf8"));
    expect(manifest.start_url).toBe("/accept");
    expect(manifest.shortcuts[0].url).toBe("/accept");
    const sitemap = readFileSync(new URL("../client/public/sitemap.xml", import.meta.url), "utf8");
    for (const flow of ["accept", "swap", "transfer", "set-rate"]) {
      expect(sitemap).toContain(`<loc>https://pay.sera.cx/${flow}</loc>`);
    }
    expect(sitemap).not.toContain("<loc>https://pay.sera.cx/demo</loc>");
  });

  it("fails the build for a mistyped statistic", () => {
    expect(() => renderLandingGuideStats("{{accept.step}}")).toThrow("{{accept.step}}");
    expect(() => renderLandingGuideStats("{{bogus.checks}}")).toThrow("{{bogus.checks}}");
  });
});
