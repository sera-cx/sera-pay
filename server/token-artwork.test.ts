import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { StablecoinLogo } from "../client/src/pages/integrations/StablecoinLogo";
import {
  bundledTokenArtwork,
  defaultTokenArtwork,
} from "../client/src/lib/token-artwork";

describe("Sera picker artwork", () => {
  it.each([
    ["USDC", "usdc"],
    ["usdc.e", "usdc.e"],
    ["AEDZ", "zandaed"],
    ["ARYZEEGBP", "egbp"],
    ["EUROP", "eur%C3%B8p"],
    ["EURØP", "eur%C3%B8p"],
    ["TNEUR", "tnuer"],
    ["USDT0", "usdt"],
  ])("resolves %s to its bundled webapp image", (symbol, filename) => {
    expect(bundledTokenArtwork(symbol)).toBe(`/token-icons/${filename}.webp`);
  });

  it("uses the local Sera fallback for unknown or invalid picker symbols", () => {
    const icon = renderToStaticMarkup(
      React.createElement(StablecoinLogo, {
        symbol: "../mystery",
        loading: "lazy",
      }),
    );
    expect(icon).toContain(`src="${defaultTokenArtwork}"`);
    expect(icon).toContain('loading="lazy"');
  });

  it("ignores legacy registry artwork URLs", () => {
    const coin = { symbol: "USDC", logoUri: "https://example.test/remote.png" };
    const icon = renderToStaticMarkup(
      React.createElement(StablecoinLogo, coin),
    );
    expect(icon).toContain('src="/token-icons/usdc.webp"');
    expect(icon).not.toContain("example.test");
  });
});
