import { catalog, integrationPath } from "./integration-catalog";

const guides = {
  accept: {
    title: "Accept stablecoin payments",
    description: "Build merchant payment links and QR codes in your app. Let customers review the amount and token at checkout, then track payments for each link.",
  },
  swap: {
    title: "Swap stablecoins on Ethereum",
    description: "Quote a stablecoin swap and show the minimum the user will receive. Use the Sera API to submit the signed order and track settlement.",
  },
  transfer: {
    title: "Transfer stablecoins between wallets",
    description: "Prepare an ERC-20 transfer and review the recipient and network fee. Broadcast the signed transaction with the Sera API and record its hash.",
  },
  "set-rate": {
    title: "Set a rate with stablecoin limit orders",
    description: "Place a limit order from a funded Sera Vault. Preview the rate, sign the order, track fills, and cancel the unfilled amount.",
  },
} as const;

export function guideMetadata(originalUrl: string) {
  const pathname = originalUrl.split(/[?#]/, 1)[0];
  const search = originalUrl.slice(pathname.length).split("#", 1)[0];
  const route = integrationPath(pathname);
  if (!route) return null;
  if (!route.guide && route.flow === "accept" && new URLSearchParams(search).has("payment")) return null;

  const url = "https://pay.sera.cx/" + route.flow;
  if (route.guide) {
    const { title, description } = guides[route.flow];
    return { title: title + " | Sera API guide", description, url: url + "/guide", type: "article" as const };
  }
  const { demoTitle, demoIntro } = catalog[route.flow];
  return { title: demoTitle + " | SeraPay", description: demoIntro, url, type: "website" as const };
}

function pageTags(metadata: NonNullable<ReturnType<typeof guideMetadata>>) {
  const { title, description, url, type } = metadata;
  const image = "https://pay.sera.cx/og-home.png";
  const imageAlt = "SeraPay checkout with a QR code for stablecoin payments";
  const schema = {
    "@context": "https://schema.org",
    ...(type === "article" ? { "@type": "TechArticle", headline: title } : { "@type": "WebApplication", name: title }),
    description, url, image,
  };
  // Only static catalog values and the canonical URL go into shared previews.
  return `<title>${title}</title>
    <meta name="description" content="${description}" />
    <link rel="canonical" href="${url}" />
    <meta property="og:type" content="${type}" />
    <meta property="og:site_name" content="SeraPay" />
    <meta property="og:locale" content="en_US" />
    <meta property="og:title" content="${title}" />
    <meta property="og:description" content="${description}" />
    <meta property="og:url" content="${url}" />
    <meta property="og:image" content="${image}" />
    <meta property="og:image:type" content="image/png" />
    <meta property="og:image:width" content="1280" />
    <meta property="og:image:height" content="714" />
    <meta property="og:image:alt" content="${imageAlt}" />
    <meta name="twitter:card" content="summary_large_image" />
    <meta name="twitter:site" content="@seraprotocol" />
    <meta name="twitter:title" content="${title}" />
    <meta name="twitter:description" content="${description}" />
    <meta name="twitter:image" content="${image}" />
    <meta name="twitter:image:alt" content="${imageAlt}" />
    <script type="application/ld+json">${JSON.stringify(schema)}</script>`;
}

export function renderGuideMetadata(html: string, metadata: NonNullable<ReturnType<typeof guideMetadata>>) {
  return html.replace(/(<!-- page-metadata:start -->)([\s\S]*?)(<!-- page-metadata:end -->)/,
    (_, start: string, original: string, end: string) => {
      // A direct visit to a demo or guide can later navigate home without fetching another document.
      const saved = JSON.stringify(original).replace(/</g, "\\u003c");
      return start + pageTags(metadata) + end +
        '<script id="serapay-home-metadata" type="application/json">' + saved + '</script>';
    });
}

let originalTags: DocumentFragment | undefined;
let activeRoute: string | undefined;

export function syncGuideMetadata(path: string) {
  const metadata = guideMetadata(path);
  const route = metadata?.url ?? "";
  if (route === activeRoute) return;
  const comments = Array.from(document.head.childNodes).filter(node => node.nodeType === Node.COMMENT_NODE);
  const start = comments.find(node => node.textContent?.trim() === "page-metadata:start");
  const end = comments.find(node => node.textContent?.trim() === "page-metadata:end");
  if (!start || !end) return;
  const range = document.createRange();
  range.setStartAfter(start);
  range.setEndBefore(end);
  if (!originalTags) {
    const backup = document.getElementById("serapay-home-metadata")?.textContent;
    originalTags = backup ? range.createContextualFragment(JSON.parse(backup)) : range.cloneContents();
    // On the initial page the server already supplied the matching tags.
    if (document.head.querySelector<HTMLLinkElement>('link[rel="canonical"]')?.href === metadata?.url) {
      activeRoute = route;
      return;
    }
  }
  const next = metadata ? range.createContextualFragment(pageTags(metadata)) : originalTags.cloneNode(true);
  range.deleteContents();
  range.insertNode(next);
  activeRoute = route;
}
