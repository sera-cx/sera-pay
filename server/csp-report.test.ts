import { describe, expect, it } from "vitest";
import { reportedCspDirectives } from "./_core/security";

describe("browser policy diagnostics", () => {
  it("keeps only a recognized directive from a legacy checkout report", () => {
    expect(reportedCspDirectives({ "csp-report": {
      "effective-directive": "frame-src", "document-uri": "https://example.com/pay/example-checkout",
      referrer: "https://example.com/?token=example", "script-sample": "example",
    } })).toEqual(["frame-src"]);
  });

  it("deduplicates standard reports and drops unrecognized fields and directives", () => {
    expect(reportedCspDirectives([
      { body: { effectiveDirective: "connect-src", blockedURL: "https://example.com/private" } },
      { body: { effectiveDirective: "connect-src" } },
      { body: { effectiveDirective: "customer-supplied-data" } }, null,
    ])).toEqual(["connect-src"]);
    expect(reportedCspDirectives({})).toEqual([]);
  });
});
