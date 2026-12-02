import React from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import type { Options } from "qr-code-styling";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { QRStyled } from "../client/src/components/QRStyled";

const qrOptions = vi.hoisted(() => vi.fn<(options: Options) => void>());
vi.mock("qr-code-styling", () => ({ default: class {
  constructor(options: Options) { qrOptions(options); }
  append() {}
} }));

let renderer: ReactTestRenderer;
const value = "https://pay.sera.cx/pay/merchant-request";
beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  qrOptions.mockClear();
});
afterEach(async () => {
  await act(async () => renderer?.unmount());
  vi.unstubAllGlobals();
});

it.each([undefined, "/icon-512.png"])("retains the merchant standard QR defaults with logo %s", async logo => {
  const container = { replaceChildren() {}, querySelectorAll: () => [] };
  await act(async () => {
    renderer = create(React.createElement(QRStyled, { value, logo }), { createNodeMock: () => container });
  });
  expect(qrOptions).toHaveBeenCalledOnce();
  const [options] = qrOptions.mock.calls[0];
  expect(options).toMatchObject({ width: 220, height: 220, margin: 9, data: value, type: "svg",
    dotsOptions: { type: "square", color: "#000000" }, backgroundOptions: { color: "#ffffff" },
    qrOptions: { errorCorrectionLevel: logo ? "H" : "M" },
  });
  expect(options.image).toBe(logo);
  if (logo) expect(options.imageOptions).toMatchObject({ imageSize: 0.28, hideBackgroundDots: true, margin: 3 });
});

it("paints the merchant advanced QR before loading the logo and keeps the original fallback if it fails", async () => {
  let logoImage: { src?: string; onerror?: () => void } | undefined;
  vi.stubGlobal("Image", class { constructor() { logoImage = this; } src = ""; });
  vi.stubGlobal("window", { devicePixelRatio: 2 });
  const ctx = { setTransform: vi.fn(), clearRect() {}, fillRect: vi.fn(), beginPath() {}, moveTo() {}, lineTo() {},
    quadraticCurveTo() {}, closePath() {}, fill() {}, stroke() {} };
  const canvas = { style: {}, width: 0, height: 0, getContext: () => ctx };
  await act(async () => {
    renderer = create(React.createElement(QRStyled, { value, mode: "advanced", logo: "/missing-logo.png" }), {
      createNodeMock: node => node.type === "canvas" ? canvas : {},
    });
  });
  expect(canvas).toMatchObject({ width: 440, height: 440, style: { width: "220px", height: "220px" } });
  expect(logoImage?.src).toBe("/missing-logo.png");
  const initialDrawing = ctx.fillRect.mock.calls.slice();
  expect(initialDrawing.length).toBeGreaterThan(100);
  ctx.fillRect.mockClear();
  logoImage?.onerror?.();
  expect(ctx.fillRect.mock.calls).toEqual(initialDrawing);
});
