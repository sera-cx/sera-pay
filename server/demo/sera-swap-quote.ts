export * from "../sera-swap-quote";
import {
  solveSeraFixedOutputQuote as solveQuote,
  type SolveSeraFixedOutputQuoteOptions,
} from "../sera-swap-quote";

export function solveSeraFixedOutputQuote(options: SolveSeraFixedOutputQuoteOptions) {
  return solveQuote({ ...options, allowOpenAmountReceiveLess: true });
}
