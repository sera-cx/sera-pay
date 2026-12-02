import { verifyCheckoutLink } from "./payment";
import { useQuery } from "@tanstack/react-query";
import { useParams } from "wouter";
import { Skeleton } from "@/components/ui/skeleton";
import PayPage from "./PayPage";

export default function CheckoutEntry() {
  const { encoded = "" } = useParams<{ encoded: string }>();
  const check = useQuery({
    queryKey: ["verify-demo-checkout-link", encoded],
    queryFn: ({ signal }) => verifyCheckoutLink(encoded, signal),
    gcTime: 0,
    staleTime: 0,
    // Verify on entry. Starting an attempt rechecks its terms on the server.
    // A background refresh must not interrupt an active wallet prompt.
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
    networkMode: "always",
  });
  if (check.data && !check.isError) {
    return <PayPage key={encoded} linkStatus={check.data} checkingLink={check.isFetching}
      onCheckLink={() => void check.refetch()} />;
  }

  return (
    <main className="mx-auto mt-16 max-w-md px-4">
      {check.isPending ? (
        <div role="status" aria-label="Checking payment link" className="space-y-3 rounded-2xl bg-white p-5">
          <Skeleton className="h-5 w-32" /><Skeleton className="h-12 w-full" /><Skeleton className="h-10 w-full" />
        </div>
      ) : (
        <section aria-live="polite" className="rounded-2xl bg-white p-6 shadow-sm">
          <h1 className="text-lg font-semibold">{check.isError ? "Payment link unavailable" : "Invalid payment link"}</h1>
          <p className="mt-2 text-sm">{check.isError ? "We couldn’t check this link. Try again to see the payment details." : "Ask the merchant to share a new payment link."}</p>
          {check.isError && <button type="button" onClick={() => void check.refetch()} className="mt-4 rounded-xl bg-emerald-800 px-4 py-2 text-sm font-semibold text-white">Try again</button>}
        </section>
      )}
    </main>
  );
}
