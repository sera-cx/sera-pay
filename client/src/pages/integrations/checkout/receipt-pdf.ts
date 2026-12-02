import html2canvas from "html2canvas";
import { jsPDF } from "jspdf";

// Find a gap between painted lines. A flat row can still cross the two edges of a colored box.
export function receiptPageBreak(pixels: Uint32Array, width: number): number {
  const height = pixels.length / width;
  let flatRows = 0;
  for (let y = height - 1; y >= 0; y--) {
    let transitions = 0;
    const start = y * width;
    for (let x = 1; x < width && transitions <= 6; x++) {
      if (pixels[start + x] !== pixels[start + x - 1]) transitions++;
    }
    flatRows = transitions <= 6 ? flatRows + 1 : 0;
    if (flatRows === 3) return y + 1;
  }
  return height;
}

export async function createReceiptPdf(receipt: HTMLElement) {
  await document.fonts.ready;
  if (!receipt.isConnected || !receipt.clientWidth || !receipt.clientHeight) throw new Error("Receipt is unavailable");
  const image = await html2canvas(receipt, {
    backgroundColor: "#fff",
    scale: 2,
    useCORS: true,
    logging: false,
    onclone(doc, card) {
      // html2canvas cannot parse the OKLCH theme used on screen. Scope sRGB colors to its clone.
      const style = doc.createElement("style");
      style.textContent = `
        :root {
          --background: white; --foreground: #292522; --border: #e5e7eb; --ring: #94a3b8;
          --color-gray-200: #e5e7eb; --color-gray-300: #d1d5db; --color-gray-400: #9ca3af;
          --color-gray-500: #6b7280; --color-gray-600: #4b5563; --color-gray-700: #374151;
        }
      `;
      doc.head.append(style);
      // SVG descendants arrive with computed border colors copied into inline styles.
      for (const svg of card.querySelectorAll<SVGElement>("svg, svg *")) {
        svg.style.setProperty("border-color", "transparent", "important");
      }
    },
  });

  const pdf = new jsPDF({ unit: "mm", format: "a4", compress: true });
  const source = image.getContext("2d");
  if (!source || !image.width || !image.height) throw new Error("Receipt image is unavailable");
  const width = 135;
  const margin = 14;
  const left = (pdf.internal.pageSize.getWidth() - width) / 2;
  const pagePixels = Math.floor((pdf.internal.pageSize.getHeight() - 2 * margin) * image.width / width);
  const strip = document.createElement("canvas");
  strip.width = image.width;
  for (let top = 0; top < image.height;) {
    let bottom = Math.min(top + pagePixels, image.height);
    if (bottom < image.height) {
      const bandTop = Math.max(top + 1, bottom - 96);
      if (bottom > bandTop) {
        const band = source.getImageData(0, bandTop, image.width, bottom - bandTop);
        bottom = bandTop + receiptPageBreak(new Uint32Array(band.data.buffer), band.width);
      }
    }
    strip.height = bottom - top;
    const ctx = strip.getContext("2d");
    if (!ctx) throw new Error("Receipt image is unavailable");
    ctx.drawImage(image, 0, top, image.width, strip.height, 0, 0, strip.width, strip.height);
    if (top > 0) pdf.addPage();
    pdf.addImage(strip.toDataURL("image/png"), "PNG", left, margin, width, strip.height * width / image.width);
    top = bottom;
  }
  return pdf;
}
