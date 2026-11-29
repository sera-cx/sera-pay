import { createAcceptGuide } from "./accept";
import { setRate } from "./set-rate";
import { transfer } from "./transfer";
import type { GuideContent } from "./types";

export function createGuides(paymentQrComponent: string) {
  return {
    transfer,
    "set-rate": setRate,
    accept: createAcceptGuide(paymentQrComponent),
  } satisfies Record<string, GuideContent>;
}
