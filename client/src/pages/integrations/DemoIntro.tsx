import React from "react";
import { ArrowDownUp, Check, QrCode, Send, SlidersHorizontal } from "lucide-react";
import { catalog, type Flow } from "./catalog";

const flowIcons = { swap: ArrowDownUp, transfer: Send, "set-rate": SlidersHorizontal, accept: QrCode };

export function DemoIntro({ flow, reviewing = false, stepLabel }: {
  flow: Flow;
  reviewing?: boolean;
  stepLabel?: string;
}) {
  const { demoTitle, demoIntro, demoReview } = catalog[flow];
  const Icon = flowIcons[flow];
  return (
    <header className="si-guided-intro">
      <div className="si-widget-heading">
        <span className="si-flow-icon" aria-hidden="true"><Icon size={18} strokeWidth={1.8} /></span>
        <div className="si-intro-copy">
          <h1>{demoTitle}</h1>
          <p>{demoIntro}</p>
        </div>
      </div>
      <ol className="si-review-steps" aria-label="Demo steps" role="list">
        <li aria-current={reviewing ? undefined : "step"} data-complete={reviewing || undefined}>
          <span aria-hidden="true">{reviewing ? <Check size={12} strokeWidth={2.5} /> : "1"}</span>Enter details
        </li>
        <li aria-current={reviewing ? "step" : undefined}>
          <span aria-hidden="true">2</span>{stepLabel ?? demoReview}
        </li>
      </ol>
    </header>
  );
}
