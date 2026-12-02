import { lazy, Suspense, useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Download } from "lucide-react";
import type { MerchantProfile } from "@/hooks/use-merchant";
import type { QrStyle } from "@/components/QRStyled";
import { PaymentQrCode } from "./PaymentQrCode";

const StyledQR = lazy(() => import("@/components/QRStyled").then(module => ({ default: module.QRStyled })));
type QrProfile = Pick<MerchantProfile, "qrStyle" | "qrMode" | "qrFgColor" | "qrBgColor" | "logoData">;

// Byte capacities of a version 40 QR symbol. Signed checkout URLs use ASCII.
export function paymentQrLevel(value: string) {
  const bytes = new TextEncoder().encode(value).length;
  if (bytes <= 1273) return "H";
  if (bytes <= 2331) return "M";
  if (bytes <= 2953) return "L";
  return null;
}

function merchantQrStyle(value: string | null | undefined): QrStyle {
  if (value === "classic" || value === "dots" || value === "classy-rounded") return value;
  return value === "classy" ? "classy-rounded" : "rounded";
}

async function rasterize(source: Blob | HTMLCanvasElement, pixels: number) {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = pixels;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) return null;
  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, pixels, pixels);
  if (source instanceof Blob) {
    const url = URL.createObjectURL(source);
    try {
      const image = new Image();
      image.src = url;
      await image.decode();
      context.drawImage(image, 0, 0, pixels, pixels);
    } finally {
      URL.revokeObjectURL(url);
    }
  } else {
    context.imageSmoothingEnabled = false;
    context.drawImage(source, 0, 0, pixels, pixels);
  }
  return canvas;
}

async function scan(canvas: HTMLCanvasElement | null) {
  const pixels = canvas?.getContext("2d")?.getImageData(0, 0, canvas.width, canvas.height);
  if (!pixels) return;
  const { default: readQr } = await import("jsqr");
  return readQr(pixels.data, pixels.width, pixels.height)?.data;
}

export function MerchantPaymentQrCode({ value, size = 320, title, logoSrc, profile, downloadable = false }: {
  value: string;
  size?: number;
  title?: string;
  logoSrc?: string;
  profile?: QrProfile | null;
  downloadable?: boolean;
}) {
  const level = useMemo(() => paymentQrLevel(value), [value]);
  const container = useRef<HTMLDivElement>(null);
  const [available, setAvailable] = useState(size);
  const [saving, setSaving] = useState(false);
  const [downloadError, setDownloadError] = useState(false);
  useLayoutEffect(() => {
    const element = container.current;
    if (!element) return;
    const fit = () => {
      const width = element.getBoundingClientRect().width;
      if (width > 0) setAvailable(Math.floor(Math.min(size, width)));
    };
    fit();
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(fit);
    observer?.observe(element);
    return () => observer?.disconnect();
  }, [size, level]);

  const design = useMemo(() => ({
    value, size: available,
    logo: level === "L" && profile?.qrMode !== "advanced" ? undefined : profile?.logoData || logoSrc,
    mode: profile?.qrMode === "advanced" ? "advanced" as const : "standard" as const,
    style: merchantQrStyle(profile?.qrStyle),
    fgColor: profile?.qrFgColor || "#000000", bgColor: profile?.qrBgColor || "#ffffff",
  }), [value, level, available, logoSrc, profile?.logoData, profile?.qrMode, profile?.qrStyle, profile?.qrFgColor, profile?.qrBgColor]);
  const [checked, setChecked] = useState<{ design: typeof design; image: HTMLCanvasElement | null } | null>(null);
  const [retried, setRetried] = useState<typeof design | null>(null);
  const drawingLevel = level === "H" && retried !== design ? "M" : level;
  const current = useRef<typeof design | null>(null);
  useLayoutEffect(() => {
    current.current = design;
    return () => { current.current = null; };
  }, [design]);
  const verify = useCallback(async (source: Blob | HTMLCanvasElement | null) => {
    const pixels = Math.max(1, Math.round(design.size * (window.devicePixelRatio || 1)));
    const image = source && await rasterize(source, pixels).catch(() => null);
    const decoded = image && await scan(image).catch(() => null);
    if (current.current !== design) return;
    if (decoded !== value && level === "H" && drawingLevel === "M") {
      // Higher redundancy produces a different matrix while retaining the merchant artwork.
      setRetried(design);
      return;
    }
    setChecked({ design, image: decoded === value ? image : null });
  }, [design, value, drawingLevel, level]);

  async function download() {
    if (!level || saving) return;
    setSaving(true);
    setDownloadError(false);
    try {
      let png = checked?.design === design ? checked.image : null;
      if (!png) {
        const { toCanvas } = await import("qrcode");
        png = await toCanvas(value, { scale: 3, margin: 4, errorCorrectionLevel: level === "L" ? "L" : "M" });
        if (await scan(png) !== value) throw new Error("QR verification failed");
      }
      // Enlarge verified pixels by a whole factor so printed logos and modules stay sharp.
      for (let factor = Math.ceil(1024 / png.width); factor > 1; factor--) {
        const enlarged = await rasterize(png, png.width * factor);
        if (enlarged && await scan(enlarged) === value) {
          png = enlarged;
          break;
        }
      }
      const blob = await new Promise<Blob | null>(resolve => png.toBlob(resolve, "image/png"));
      if (!blob) throw new Error("Empty QR image");
      if (current.current !== design) return;
      const objectUrl = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = objectUrl;
      link.download = "serapay-payment-qr.png";
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
    } catch {
      if (current.current === design) setDownloadError(true);
    } finally {
      setSaving(false);
    }
  }

  if (!level) return <p role="status">This link is too long for a QR code. Use Copy payment link to share it.</p>;
  const render = !profile ? "plain" : checked?.design !== design ? "checking" : checked.image ? design.mode : "plain";
  const plain = <PaymentQrCode value={value} size={size} title={title} level={level === "L" ? "L" : "M"}
    logoSrc={level === "H" && !profile ? logoSrc : undefined} />;
  return (
    <div ref={container} data-qr-render={render} style={{ width: "100%", maxWidth: size, display: "grid", justifyItems: "center", gap: 10 }}>
      {render !== "plain" ? (
        <Suspense fallback={plain}><StyledQR {...design} level={drawingLevel ?? undefined} title={title} onDraw={verify} /></Suspense>
      ) : plain}
      {downloadable && <button className="si-button" type="button" disabled={saving || render === "checking"} onClick={download}>
        <Download size={15} aria-hidden="true" /> {saving ? "Preparing PNG…" : "Download QR"}
      </button>}
      {downloadError && <p role="status">Couldn’t save the QR image. Try again or copy the payment link.</p>}
    </div>
  );
}
