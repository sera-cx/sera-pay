export const expiryChoices = ["none", "15m", "1h", "24h", "7d"] as const;
export type LinkExpiry = (typeof expiryChoices)[number];

export const expiryLabels: Record<LinkExpiry, string> = {
  none: "No expiry",
  "15m": "15 min",
  "1h": "1 hour",
  "24h": "24 hours",
  "7d": "7 days",
};

const minutes = { "15m": 15, "1h": 60, "24h": 1440, "7d": 10080 };

export function linkExpiresAt(choice: LinkExpiry, createdAt = Date.now()) {
  return choice === "none" ? undefined : createdAt + minutes[choice] * 60_000;
}
