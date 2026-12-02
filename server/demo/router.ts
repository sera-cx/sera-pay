import { Router } from "express";
import rateLimit from "express-rate-limit";
import { integrationWidgetRouter } from "./integration-widget-routes";
import { paymentRouter, startDemoPaymentWorkers } from "./payment-routes";
import { assertDemoStorageReady } from "./db";

export const integrationDemoRouter = Router();

const checkoutLimit = rateLimit({
  windowMs: 60_000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many payment requests. Please try again shortly." },
});
integrationDemoRouter.use(["/payment/create", "/payment/swap/quote", "/payment/swap/submit"], checkoutLimit);
integrationDemoRouter.use("/payment/estimate", rateLimit({
  windowMs: 60_000, limit: 40, standardHeaders: true, legacyHeaders: false,
  message: { errorCode: "sera_rate_limited" },
}));
integrationDemoRouter.use(integrationWidgetRouter);
integrationDemoRouter.use(paymentRouter);

// Recover in-flight demo payments after a replica restart, including before its first visitor.
// Main checkout and read-only public API requests can still run while a demo migration is pending.
if (process.env.NODE_ENV !== "test") {
  let checking = false;
  const startWhenReady = async () => {
    if (checking) return;
    checking = true;
    try {
      await assertDemoStorageReady();
      startDemoPaymentWorkers();
      clearInterval(retry);
    } catch {
      // The demo pool owns its connectivity cooldown. Retry on the next tick.
    } finally {
      checking = false;
    }
  };
  const retry = setInterval(startWhenReady, 60_000);
  retry.unref();
  void startWhenReady();
}
