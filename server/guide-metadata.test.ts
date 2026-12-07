import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { guideMetadata, renderGuideMetadata } from "../shared/guide-metadata";

const template = readFileSync(new URL("../client/index.html", import.meta.url), "utf8");
const landing = readFileSync(new URL("../client/landing.html", import.meta.url), "utf8");
const png = readFileSync(new URL("../client/public/og-home.png", import.meta.url));
const site = "https://pay.sera.cx";

it("keeps the shared PNG below WhatsApp's recommended 600 KB limit", () => {
  expect(png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
  expect(png.length).toBeLessThan(600_000);
});

function expectShareCard(
  html: string, type: "website" | "article", url: string,
  copy: { title: string; description: string; shareDescription?: string },
) {
  const head = html.split("<head>")[1].split("</head>")[0]
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "").replace(/<!--[\s\S]*?-->/g, "");
  const tags = head.match(/<meta\s[^>]*>/gi) ?? [];
  function meta(key: string) {
    const attribute = key.startsWith("og:") ? "property" : "name";
    const matches = tags.filter(tag => tag.includes(`${attribute}="${key}"`));
    expect(matches, key).toHaveLength(1);
    const value = matches[0].match(/\scontent="([^"]*)"/)?.[1];
    expect(value, key).toMatch(/\S/);
    return value!;
  }

  const titles = [...head.matchAll(/<title>([^<]*)<\/title>/gi)];
  expect(titles).toHaveLength(1);
  expect(titles[0][1]).toBe(copy.title);
  expect(meta("og:title")).toBe(copy.title);
  expect(meta("twitter:title")).toBe(copy.title);
  expect(meta("description")).toBe(copy.description);
  const shareDescription = copy.shareDescription ?? copy.description;
  expect(meta("og:description")).toBe(shareDescription);
  expect(meta("twitter:description")).toBe(shareDescription);
  expect(meta("og:site_name")).toBe("SeraPay");
  expect(meta("og:locale")).toBe("en_US");
  expect(meta("og:type")).toBe(type);
  expect(new URL(meta("og:url")).href).toBe(url);
  expect(meta("twitter:card")).toBe("summary_large_image");
  expect(meta("twitter:site")).toBe("@seraprotocol");
  expect(meta("og:image")).toBe(site + "/og-home.png");
  expect(meta("twitter:image")).toBe(meta("og:image"));
  expect(meta("twitter:image:alt")).toBe(meta("og:image:alt"));
  expect(meta("og:image:type")).toBe("image/png");
  // PNG's IHDR stores the image width and height as unsigned big-endian integers.
  expect(meta("og:image:width")).toBe(String(png.readUInt32BE(16)));
  expect(meta("og:image:height")).toBe(String(png.readUInt32BE(20)));
}

it.each([["homepage", landing], ["merchant app", template]])(
  "shares the %s with the root site URL", (_name, html) => {
    expectShareCard(html, "website", site + "/", {
      title: "SeraPay | Stablecoin payment API guides",
      description: "Accept, swap, transfer and price stablecoins with the Sera API. Four integration guides, each with an AI build prompt and a Sepolia test checklist.",
      shareDescription: "Four integration guides for the Sera API: Accept, Swap, Transfer and Set Rate.",
    });
  },
);

it("keeps the homepage canonical and merchant app identity at the site root", () => {
  expect(landing).toContain('<link rel="canonical" href="' + site + '/"');
  const schema = template.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
  expect(new URL(JSON.parse(schema![1]).url).href).toBe(site + "/");
});

it.each(["accept", "swap", "transfer", "set-rate"])("serves shareable metadata on the %s guide", (flow) => {
  const path = "/" + flow + "/guide";
  const metadata = guideMetadata(path + "/?network=sepolia&reference=private-reference")!;
  expect(metadata).toEqual(guideMetadata(path));
  const html = renderGuideMetadata(template, metadata);
  const canonical = site + path;
  expectShareCard(html, "article", canonical, metadata);
  expect(html).toContain('<link rel="canonical" href="' + canonical + '"');
  expect(html).toContain('"@type":"TechArticle"');
  expect(html).not.toContain('"@type": "WebApplication"');
  expect(html).not.toContain("private-reference");
  expect(html).toContain('rel="manifest"');
});

it.each(["accept", "swap", "transfer", "set-rate"])("publishes the canonical %s demo without wallet or request parameters", (flow) => {
  const path = "/" + flow;
  const metadata = guideMetadata(path + "/?network=live&reference=private-reference")!;
  expect(metadata).toEqual(guideMetadata(path));
  const html = renderGuideMetadata(template, metadata);
  expectShareCard(html, "website", site + path, metadata);
  expect(html).toContain('<link rel="canonical" href="' + site + path + '"');
  expect(html).toContain('"@type":"WebApplication"');
  expect(html).not.toContain("private-reference");
});

it.each(["/", "/?network=live", "/demo", "/accept?payment=legacy", "/accept/requests/merchant-id", "/pay/example", "/swap/guidebook", "/transfer/guide/extra"])(
  "keeps the regular page template for %s",
  (path) => { expect(guideMetadata(path)).toBeNull(); },
);
