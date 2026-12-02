import { useEffect, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { buildClientAppUrl } from "@/lib/app-url";
import { DEFAULT_MERCHANT_NAME } from "@shared/merchant-name";
import { QRStyled, QR_STYLES, type QrMode, type QrStyle } from "@/components/QRStyled";
import { MAX_IMAGE_UPLOAD_BYTES, loadImage, readFileAsDataUrl, renderCroppedImageForUpload } from "@/lib/imageUpload";

export type BrandingUpdate = {
  name?: string;
  logoData?: string | null;
  qrFgColor?: string;
  qrBgColor?: string;
  qrStyle?: QrStyle;
  qrMode?: QrMode;
};
type SaveBranding = (fields: BrandingUpdate) => Promise<{ name?: string | null; logoData?: string | null }>;
const font = "-apple-system, BlinkMacSystemFont, 'SF Pro Display', 'Inter', sans-serif";
const SERAPAY_LOGO_URL = "/icon-512.png";
const QR_PREVIEW_URL = buildClientAppUrl("/pay/preview");
const EDITABLE_QR_STYLES = QR_STYLES.filter((styleOption) => styleOption.id !== "classy");
const QR_STYLE_IDS = new Set(EDITABLE_QR_STYLES.map((styleOption) => styleOption.id));

export function normalizeQrStyleValue(value: string | null | undefined, fallback: QrStyle = "rounded"): QrStyle {
  if (value === "classy") return "classy-rounded";
  return QR_STYLE_IDS.has(value as QrStyle) ? (value as QrStyle) : fallback;
}

export function isSupportedLogoValue(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  return (
    /^data:image\/(png|jpeg|jpg|gif|webp|svg\+xml);base64,/i.test(trimmed) ||
    /^https?:\/\//i.test(trimmed) ||
    trimmed.startsWith("/")
  );
}

export function normalizeQrColor(value: string | null | undefined, fallback: string) {
  const color = (value || fallback).trim();
  return /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(color) ? color.toUpperCase() : fallback;
}

function useDialogReturnFocus() {
  const [opener] = useState(() => typeof document !== "undefined" ? document.activeElement : null);
  return (event: Event) => {
    if (opener instanceof HTMLElement && opener.isConnected) {
      event.preventDefault();
      opener.focus({ preventScroll: true });
    }
  };
}

function hexForColorPicker(value: string, fallback: string) {
  const hex = normalizeQrColor(value, fallback);
  return hex.length === 4 ? "#" + [...hex.slice(1)].map((digit) => digit.repeat(2)).join("") : hex.slice(0, 7);
}

function clampNumber(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value));
}

export function LogoAvatar({
  logoData,
  merchantName,
  accountReady,
  saveProfile,
  onLogoSaved,
  onRequestLogin,
}: {
  logoData: string;
  merchantName: string;
  accountReady: boolean;
  saveProfile: SaveBranding;
  onLogoSaved?: (newLogo: string) => void;
  onRequestLogin?: () => void;
}) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const [avatarError, setAvatarError] = useState("");
  const [avatarSuccess, setAvatarSuccess] = useState(false);
  const [failedLogo, setFailedLogo] = useState<string | null>(null);
  const showLogo = !!logoData && logoData !== failedLogo;
  useEffect(() => {
    if (!avatarSuccess) return;
    const timer = setTimeout(() => setAvatarSuccess(false), 2000);
    return () => clearTimeout(timer);
  }, [avatarSuccess]);
  const [logoCropSource, setLogoCropSource] = useState<LogoCropSource | null>(null);

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setAvatarError("");
    setAvatarSuccess(false);
    if (!accountReady) {
      setAvatarError("Account syncing");
      e.target.value = "";
      return;
    }
    try {
      if (!["image/png", "image/jpeg", "image/webp"].includes(file.type)) throw new Error("Use a PNG, JPG, or WebP image.");
      if (file.size > MAX_IMAGE_UPLOAD_BYTES) throw new Error("Image must be 10 MB or smaller.");
      const dataUrl = await readFileAsDataUrl(file);
      const image = await loadImage(dataUrl);
      setLogoCropSource({
        dataUrl,
        width: image.naturalWidth || image.width,
        height: image.naturalHeight || image.height,
        fileName: file.name,
      });
    } catch (err) {
      setAvatarError(err instanceof Error ? err.message : "Upload failed");
    }
    // Reset input so same file can be re-selected
    e.target.value = "";
  };

  const uploadLogoData = async (dataUrl: string) => {
    if (!accountReady) {
      setAvatarError("Account syncing");
      return;
    }
    setUploading(true);
    setAvatarError("");
    setAvatarSuccess(false);
    try {
      const saved = await saveProfile({ logoData: dataUrl });
      const savedLogo = saved.logoData || dataUrl;
      setAvatarSuccess(true);

      onLogoSaved?.(savedLogo);
      setLogoCropSource(null);
    } catch (err) {
      setAvatarError(err instanceof Error ? err.message : "Upload failed");
    } finally {
      setUploading(false);
    }
  };

  const initials = merchantName
    ? merchantName.trim().split(/\s+/).slice(0, 2).map(word => Array.from(word)[0]).join("").toUpperCase()
    : "?";

  return (
    <div style={{ position: "relative", flexShrink: 0 }}>
      <button
        type="button"
        aria-label="Change store profile image"
        disabled={uploading || (!accountReady && !onRequestLogin)}
        className="logo-avatar-btn"
        onClick={onRequestLogin ?? (() => fileInputRef.current?.click())}
        title={onRequestLogin ? "Log in to edit your store logo" : "Tap to upload logo"}
        style={{
          width: 48, height: 48, borderRadius: "50%",
          border: "2px solid rgba(78,206,154,0.5)",
          background: showLogo ? "transparent" : "#E8F8F0",
          display: "flex", alignItems: "center", justifyContent: "center",
          cursor: "pointer", overflow: "visible", flexShrink: 0, padding: 0,
          position: "relative",
          animation: "avatarRing 2.5s ease-in-out infinite",
        }}
      >
        {uploading ? (
          <div style={{ width: 16, height: 16, borderRadius: "50%", border: "2px solid rgba(0,200,83,0.2)", borderTopColor: "#00C853", animation: "spin 0.7s linear infinite" }} />
        ) : showLogo ? (
          <img src={logoData} alt="Logo" onError={() => setFailedLogo(logoData)} style={{ width: "100%", height: "100%", objectFit: "cover", borderRadius: "50%" }} />
        ) : (
          <span style={{ fontSize: 13, fontWeight: 700, color: "#3EBE8A" }}>{initials}</span>
        )}
        {/* Camera overlay hint */}
        {!uploading && (
          <div style={{
            position: "absolute", bottom: -2, right: -2,
            width: 17, height: 17, borderRadius: "50%",
            background: "#00C853", border: "2px solid #F2F2F7",
            display: "flex", alignItems: "center", justifyContent: "center",
          }}>
            <svg width="9" height="9" fill="none" viewBox="0 0 24 24" stroke="#fff" strokeWidth={2.7}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M12 4v16m8-8H4" />
            </svg>
          </div>
        )}
      </button>
      {!onRequestLogin && <input
        ref={fileInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp"
        style={{ display: "none" }}
        onChange={handleFileChange}
      />}
      {/* Inline error/success tooltip */}
      {(avatarError || avatarSuccess) && (
        <span style={{
          position: "absolute", top: 52, left: 0,
          fontSize: 10, fontWeight: 600, whiteSpace: "nowrap",
          color: avatarError ? "#FF3B30" : "#00A855",
          background: avatarError ? "#FFF0F0" : "#E8F8F0",
          padding: "2px 6px", borderRadius: 6,
          pointerEvents: "none",
        }}>
          {avatarError || "✓ Saved"}
        </span>
      )}
      {logoCropSource ? (
        <LogoCropModal
          source={logoCropSource}
          uploading={uploading}
          onCancel={() => {
            if (!uploading) setLogoCropSource(null);
          }}
          onConfirm={uploadLogoData}
          error={avatarError}
        />
      ) : null}
    </div>
  );
}

type LogoCropSource = {
  dataUrl: string;
  width: number;
  height: number;
  fileName: string;
};

function LogoCropModal({
  source,
  uploading,
  onCancel,
  onConfirm,
  error,
}: {
  source: LogoCropSource;
  uploading: boolean;
  onCancel: () => void;
  onConfirm: (dataUrl: string) => Promise<void>;
  error: string;
}) {
  const restoreFocus = useDialogReturnFocus();
  const [frameSize, setFrameSize] = useState(300);
  const [cropError, setCropError] = useState("");
  const [preparing, setPreparing] = useState(false);
  const busy = preparing || uploading;
  const baseScale = Math.max(frameSize / source.width, frameSize / source.height);
  const [zoom, setZoom] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const dragRef = useRef<{ pointerId: number; x: number; y: number; startX: number; startY: number } | null>(null);
  const displayW = source.width * baseScale * zoom;
  const displayH = source.height * baseScale * zoom;
  const maxOffsetX = Math.max(0, (displayW - frameSize) / 2);
  const maxOffsetY = Math.max(0, (displayH - frameSize) / 2);
  const safeOffset = { x: clampNumber(offset.x, -maxOffsetX, maxOffsetX), y: clampNumber(offset.y, -maxOffsetY, maxOffsetY) };

  useEffect(() => {
    setOffset((current) => ({
      x: clampNumber(current.x, -maxOffsetX, maxOffsetX),
      y: clampNumber(current.y, -maxOffsetY, maxOffsetY),
    }));
  }, [maxOffsetX, maxOffsetY]);

  const prepareLogo = async () => {
    const scale = baseScale * zoom;
    const drawnX = (frameSize - displayW) / 2 + safeOffset.x;
    const drawnY = (frameSize - displayH) / 2 + safeOffset.y;
    const prepared = await renderCroppedImageForUpload({
      source: source.dataUrl,
      crop: {
        x: clampNumber(-drawnX / scale, 0, source.width),
        y: clampNumber(-drawnY / scale, 0, source.height),
        width: Math.min(frameSize / scale, source.width),
        height: Math.min(frameSize / scale, source.height),
      },
      outputWidth: 1024,
      outputHeight: 1024,
      quality: 0.9,
    });
    return prepared.dataUrl;
  };

  return (
    <Dialog.Root open onOpenChange={(open) => { if (!open && !busy) onCancel(); }}>
      <Dialog.Portal>
      <Dialog.Overlay style={{ position: "fixed", inset: 0, zIndex: 80, background: "rgba(0,0,0,0.45)", backdropFilter: "blur(6px)" }} />
      <Dialog.Content aria-describedby={undefined} onCloseAutoFocus={restoreFocus} style={{ position: "fixed", top: "50%", left: "50%", transform: "translate(-50%,-50%)", zIndex: 81, width: "min(420px, calc(100vw - 28px))", maxHeight: "calc(100dvh - 24px)", overflowY: "auto", borderRadius: 22, background: "#fff", boxShadow: "0 24px 70px rgba(10,31,26,0.22)", padding: 20, boxSizing: "border-box" }}>
          <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 12, marginBottom: 16 }}>
            <div>
              <Dialog.Title style={{ margin: 0, color: "#0A1F1A", fontSize: 18, fontWeight: 800 }}>Crop logo</Dialog.Title>
              <p style={{ margin: "6px 0 0", color: "rgba(60,60,67,0.58)", fontSize: 13, lineHeight: 1.45 }}>Drag to reposition, then adjust the scale.</p>
            </div>
            <button
              type="button"
              onClick={onCancel}
              disabled={busy}
              aria-label="Cancel crop"
              style={{ width: 36, height: 36, borderRadius: "50%", border: "none", background: "#F2F2F7", color: "rgba(60,60,67,0.55)", cursor: busy ? "default" : "pointer", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}
            >
              <svg width="14" height="14" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}><path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" /></svg>
            </button>
          </div>
          <div
            ref={(frame) => { if (frame?.clientWidth && frame.clientWidth !== frameSize) setFrameSize(frame.clientWidth); }}
            style={{ position: "relative", width: "min(300px, 100%)", aspectRatio: "1 / 1", margin: "0 auto", overflow: "hidden", borderRadius: 22, border: "2px solid #00C896", background: "#E6FAF5", touchAction: "none", boxShadow: "inset 0 0 0 1px rgba(255,255,255,0.72)" }}
            onPointerDown={(event) => {
              event.currentTarget.setPointerCapture(event.pointerId);
              dragRef.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, startX: safeOffset.x, startY: safeOffset.y };
            }}
            onPointerMove={(event) => {
              const drag = dragRef.current;
              if (!drag || drag.pointerId !== event.pointerId) return;
              setOffset({
                x: clampNumber(drag.startX + event.clientX - drag.x, -maxOffsetX, maxOffsetX),
                y: clampNumber(drag.startY + event.clientY - drag.y, -maxOffsetY, maxOffsetY),
              });
            }}
            onPointerUp={() => { dragRef.current = null; }}
            onPointerCancel={() => { dragRef.current = null; }}
          >
            <img
              src={source.dataUrl}
              alt=""
              draggable={false}
              style={{ position: "absolute", left: "50%", top: "50%", width: displayW, height: displayH, maxWidth: "none", userSelect: "none", transform: `translate(calc(-50% + ${safeOffset.x}px), calc(-50% + ${safeOffset.y}px))` }}
            />
          </div>
          <div style={{ marginTop: 18 }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 8, color: "rgba(60,60,67,0.55)", fontSize: 12, fontWeight: 700 }}>
              <span>Scale</span>
              <span>{Math.round(zoom * 100)}%</span>
            </div>
            <input aria-label="Logo scale" type="range" min="1" max="3" step="0.01" value={zoom} onChange={(event) => setZoom(Number(event.target.value))} style={{ width: "100%", accentColor: "#00C853" }} />
          </div>
          {(cropError || error) && <p role="alert" style={{ color: "#a62525", fontSize: 13 }}>{cropError || error}</p>}
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1.35fr", gap: 10, marginTop: 18 }}>
            <button
              type="button"
              onClick={onCancel}
              disabled={busy}
              style={{ height: 50, borderRadius: 14, border: "1px solid rgba(10,31,26,0.10)", background: "#fff", color: "#1C1C1E", fontSize: 14, fontWeight: 750, cursor: busy ? "default" : "pointer" }}
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={async () => {
                setPreparing(true);
                setCropError("");
                try { await onConfirm(await prepareLogo()); }
                catch { setCropError("Could not prepare this image. Try a different file."); }
                finally { setPreparing(false); }
              }}
              disabled={busy}
              className="serapay-action-primary"
              style={{ height: 50, borderRadius: 14, border: "none", background: "linear-gradient(135deg, #00C896, #00A87A, #008A64)", color: "#fff", fontSize: 14, fontWeight: 800, cursor: busy ? "default" : "pointer" }}
            >
              {busy ? "Saving..." : "Confirm"}
            </button>
          </div>
      </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function QRDesignFrame({
  mode,
  style,
  dotColor,
  bgColor,
  logo,
  onModeChange,
  onStyleChange,
  onDotColorChange,
  onBgColorChange,
}: {
  mode: QrMode;
  style: QrStyle;
  dotColor: string;
  bgColor: string;
  logo?: string;
  onModeChange: (mode: QrMode) => void;
  onStyleChange: (style: QrStyle) => void;
  onDotColorChange: (color: string) => void;
  onBgColorChange: (color: string) => void;
}) {
  const previewLogo = logo || SERAPAY_LOGO_URL;
  const updateHexColor = (value: string, onChange: (color: string) => void) => {
    const normalized = value.startsWith("#") ? value : `#${value}`;
    onChange(normalized.slice(0, 9).toUpperCase());
  };

  return (
    <section style={{
      border: "1.5px solid rgba(60,60,67,0.10)",
      borderRadius: 20,
      padding: 12,
      background: "linear-gradient(180deg, #FFFFFF 0%, #FBFEFC 100%)",
      boxShadow: "0 1px 4px rgba(10,31,26,0.04)",
    }}>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 4, padding: 4, borderRadius: 14, background: "#F3F5F6", marginBottom: 12 }}>
        {([
          { id: "advanced" as QrMode, label: "Advanced QR" },
          { id: "standard" as QrMode, label: "Standard QR" },
        ]).map((option) => {
          const active = mode === option.id;
          return (
            <button
              key={option.id}
              type="button"
              aria-pressed={active}
              onClick={() => onModeChange(option.id)}
              style={{
                minHeight: 38,
                borderRadius: 11,
                border: "none",
                background: active ? "#fff" : "transparent",
                color: active ? "#0A1F1A" : "rgba(60,60,67,0.58)",
                fontSize: 13,
                fontWeight: 850,
                cursor: "pointer",
                boxShadow: active ? "0 6px 18px rgba(10,31,26,0.08), 0 1px 0 rgba(255,255,255,0.8) inset" : "none",
                transition: "background 0.16s, color 0.16s, box-shadow 0.16s",
                fontFamily: font,
              }}
            >
              {option.label}
            </button>
          );
        })}
      </div>

      <div className="serapay-qr-style-options">
        {EDITABLE_QR_STYLES.map((styleOption) => {
          const active = style === styleOption.id;
          return (
            <button
              key={styleOption.id}
              type="button"
              aria-pressed={active}
              aria-label={styleOption.label}
              onClick={() => onStyleChange(styleOption.id)}
              style={{
                minWidth: 86,
                borderRadius: 14,
                border: active ? "1.5px solid #3EBE8A" : "1px solid rgba(60,60,67,0.10)",
                background: active ? "#F0FAF6" : "#fff",
                padding: "9px 7px 8px",
                cursor: "pointer",
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                gap: 6,
                boxShadow: active ? "0 5px 14px rgba(62,190,138,0.14)" : "0 1px 3px rgba(10,31,26,0.04)",
                transition: "border 0.16s, background 0.16s, box-shadow 0.16s",
                fontFamily: font,
              }}
            >
              <QRStyled value={QR_PREVIEW_URL} size={52} fgColor={dotColor} bgColor={bgColor} style={styleOption.id} logo={previewLogo} mode={mode} />
              <span style={{ fontSize: 10, fontWeight: 750, color: active ? "#087A5B" : "rgba(60,60,67,0.58)", whiteSpace: "nowrap" }}>
                {styleOption.label}
              </span>
            </button>
          );
        })}
      </div>

      <div className="serapay-qr-color-preview">
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {([
            { label: "QR Color", value: dotColor, onChange: onDotColorChange, fallback: "#000000", disabled: mode === "advanced" },
            { label: "Background", value: bgColor, onChange: onBgColorChange, fallback: "#ffffff", disabled: false },
          ] as const).map((field) => (
            <label key={field.label} style={{ display: "block", opacity: field.disabled ? 0.48 : 1 }}>
              <span style={{ display: "block", marginBottom: 5, fontSize: 11, fontWeight: 800, color: field.disabled ? "rgba(60,60,67,0.32)" : "rgba(60,60,67,0.48)" }}>{field.label}</span>
              <span style={{
                minHeight: 48,
                borderRadius: 14,
                border: field.disabled ? "1px solid rgba(60,60,67,0.06)" : "1px solid rgba(60,60,67,0.10)",
                background: field.disabled ? "#F4F5F6" : "#fff",
                display: "flex",
                alignItems: "center",
                gap: 10,
                padding: "7px 10px",
                boxShadow: field.disabled ? "none" : "0 2px 8px rgba(10,31,26,0.04)",
                cursor: field.disabled ? "not-allowed" : "default",
              }}>
                <input
                  type="color"
                  value={hexForColorPicker(field.value, field.fallback)}
                  onChange={(event) => field.onChange(event.target.value.toUpperCase())}
                  disabled={field.disabled}
                  style={{ width: 34, height: 34, border: "none", padding: 0, background: "transparent", flexShrink: 0, cursor: field.disabled ? "not-allowed" : "pointer" }}
                  aria-label={field.label}
                />
                <input
                  type="text"
                  aria-label={field.label + " hex"}
                  value={field.value}
                  onChange={(event) => updateHexColor(event.target.value, field.onChange)}
                  disabled={field.disabled}
                  style={{ width: "100%", minWidth: 0, border: "none", outline: "none", background: "transparent", fontSize: 12, fontWeight: 800, color: field.disabled ? "rgba(60,60,67,0.45)" : "#1C1C1E", fontFamily: font }}
                />
              </span>
            </label>
          ))}
        </div>
        <div style={{
          minHeight: 180,
          borderRadius: 18,
          border: "1px solid rgba(60,60,67,0.08)",
          background: "#fff",
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
          gap: 8,
          padding: 10,
          boxShadow: "0 8px 24px rgba(10,31,26,0.06)",
        }}>
          <span style={{ fontSize: 10, fontWeight: 850, color: "rgba(60,60,67,0.42)", letterSpacing: "0.08em", textTransform: "uppercase" }}>Preview</span>
          <QRStyled value={QR_PREVIEW_URL} size={136} fgColor={dotColor} bgColor={bgColor} style={style} logo={previewLogo} mode={mode} />
        </div>
      </div>
    </section>
  );
}

export function SettingsModal({
  onClose,
  accountReady,
  saveProfile,
  initialName,
  onNameSaved,
  initialLogo,
  onLogoSaved,
  qrFgColor,
  qrBgColor,
  qrStyle,
  qrMode,
  onQrPrefsSaved,
  accountError,
  onRetryAccount,
}: {
  onClose: () => void;
  accountReady: boolean;
  saveProfile: SaveBranding;
  initialName: string;
  onNameSaved?: (name: string) => void;
  initialLogo?: string;
  onLogoSaved?: (logo: string) => void;
  qrFgColor?: string;
  qrBgColor?: string;
  qrStyle?: string;
  qrMode?: string;
  onQrPrefsSaved?: (fgColor: string, bgColor: string, style: QrStyle, mode: QrMode) => void;
  accountError?: string | null;
  onRetryAccount?: () => void;
}) {
  const restoreFocus = useDialogReturnFocus();
  const [name, setName] = useState(initialName);
  const [logoPreview, setLogoPreview] = useState(isSupportedLogoValue(initialLogo) ? initialLogo : "");
  const [dotColor, setDotColor] = useState(qrFgColor || "#000000");
  const [bgColor, setBgColor] = useState(qrBgColor || "#ffffff");
  const [selectedStyle, setSelectedStyle] = useState<QrStyle>(normalizeQrStyleValue(qrStyle));
  const [selectedQrMode, setSelectedQrMode] = useState<QrMode>((qrMode as QrMode) || "standard");
  const [saving, setSaving] = useState(false);
  const [logoSaving, setLogoSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    if (!saved) return;
    const timer = setTimeout(onClose, 900);
    return () => clearTimeout(timer);
  }, [saved, onClose]);
  const [error, setError] = useState("");
  const [logoCropSource, setLogoCropSource] = useState<LogoCropSource | null>(null);
  const logoInputRef = useRef<HTMLInputElement>(null);
  const hasNameOrQrChanges = name.trim() !== initialName.trim()
    || dotColor.toUpperCase() !== normalizeQrColor(qrFgColor, "#000000").toUpperCase()
    || bgColor.toUpperCase() !== normalizeQrColor(qrBgColor, "#ffffff").toUpperCase()
    || selectedStyle !== normalizeQrStyleValue(qrStyle)
    || selectedQrMode !== ((qrMode as QrMode) || "standard");
  const isRetryAccountAction = !accountReady && Boolean(accountError && onRetryAccount);
  const validColors = [dotColor, bgColor].every((color) => /^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(color));
  const saveDisabled = isRetryAccountAction
    ? saving || logoSaving
    : saving || logoSaving || saved || !accountReady || !hasNameOrQrChanges;
  const saveLooksActive = accountReady && hasNameOrQrChanges && !saved;

  useEffect(() => {
    setName(initialName);
  }, [initialName]);

  useEffect(() => {
    setLogoPreview(isSupportedLogoValue(initialLogo) ? initialLogo : "");
  }, [initialLogo]);

  useEffect(() => {
    setDotColor(qrFgColor || "#000000");
  }, [qrFgColor]);

  useEffect(() => {
    setBgColor(qrBgColor || "#ffffff");
  }, [qrBgColor]);

  useEffect(() => {
    setSelectedStyle(normalizeQrStyleValue(qrStyle));
  }, [qrStyle]);

  useEffect(() => {
    setSelectedQrMode((qrMode as QrMode) || "standard");
  }, [qrMode]);

  const handleLogoChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      if (!["image/png", "image/jpeg", "image/webp"].includes(file.type)) throw new Error("Use a PNG, JPG, or WebP image.");
      if (file.size > MAX_IMAGE_UPLOAD_BYTES) throw new Error("Image must be 10 MB or smaller.");
      const dataUrl = await readFileAsDataUrl(file);
      const image = await loadImage(dataUrl);
      setLogoCropSource({
        dataUrl,
        width: image.naturalWidth || image.width,
        height: image.naturalHeight || image.height,
        fileName: file.name,
      });
      setError("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Invalid image file");
    } finally {
      e.target.value = "";
    }
  };

  const saveLogoData = async (logoData: string | null) => {
    if (!accountReady) { setError("Merchant account is still syncing. Please try again shortly."); return; }
    setLogoSaving(true);
    setError("");
    try {
      const savedProfile = await saveProfile({ logoData });
      const savedLogo = logoData && isSupportedLogoValue(savedProfile.logoData) ? savedProfile.logoData : (logoData || "");
      setLogoPreview(savedLogo);
      if (onLogoSaved) onLogoSaved(savedLogo);
      setLogoCropSource(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save the logo. Try again.");
    } finally {
      setLogoSaving(false);
    }
  };

  const handleSave = async () => {
    if (!accountReady) { setError("Merchant account is still syncing. Please try again shortly."); return; }
    if (!hasNameOrQrChanges) return;
    if (name.trim().length > 120) { setError("Business name must be 120 characters or fewer"); return; }
    setSaving(true);
    setError("");
    try {
      if (!validColors) {
        setError("Enter a valid hex color, such as #00875A.");
        return;
      }
      const nextName = name.trim();
      const profile = await saveProfile({
        ...(nextName !== initialName.trim() && { name: nextName }),
        ...(normalizeQrColor(dotColor, "#000000") !== normalizeQrColor(qrFgColor, "#000000") && { qrFgColor: dotColor }),
        ...(normalizeQrColor(bgColor, "#ffffff") !== normalizeQrColor(qrBgColor, "#ffffff") && { qrBgColor: bgColor }),
        ...(selectedStyle !== normalizeQrStyleValue(qrStyle) && { qrStyle: selectedStyle }),
        ...(selectedQrMode !== (qrMode || "standard") && { qrMode: selectedQrMode }),
      });
      onNameSaved?.(profile.name ?? nextName);
      if (onQrPrefsSaved) onQrPrefsSaved(dotColor, bgColor, selectedStyle, selectedQrMode);
      setSaved(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save your settings. Try again.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog.Root open onOpenChange={(open) => { if (!open && !saving && !logoSaving) onClose(); }}>
      <Dialog.Portal>
      <style>{`@keyframes settingsIn { from { opacity:0; transform:translate(-50%,calc(-50% + 10px)) scale(0.95); } to { opacity:1; transform:translate(-50%,-50%) scale(1); } }`}</style>
      <Dialog.Overlay
        style={{ position: "fixed", inset: 0, zIndex: 70, background: "rgba(0,0,0,0.28)", backdropFilter: "blur(6px)" }}
      />
      <Dialog.Content aria-describedby={undefined} onCloseAutoFocus={restoreFocus} style={{
        position: "fixed", zIndex: 71, background: "#fff",
        top: "50%", left: "50%",
        transform: "translate(-50%,-50%)",
        width: "min(760px, calc(100vw - 36px))",
        maxHeight: "calc(100dvh - 32px)",
        borderRadius: 20,
        display: "flex", flexDirection: "column",
        animation: "settingsIn 0.22s cubic-bezier(0.34,1.2,0.64,1) both",
        boxShadow: "0 8px 48px rgba(0,0,0,0.18), 0 2px 12px rgba(0,0,0,0.08)",
        overflow: "hidden",
        overscrollBehavior: "contain",
        boxSizing: "border-box",
      }}>
        <div className="serapay-hidden-scrollbar" style={{
          display: "flex",
          flexDirection: "column",
          gap: 16,
          padding: "24px 20px max(20px, env(safe-area-inset-bottom))",
          overflowY: "auto",
          scrollbarGutter: "stable",
          boxSizing: "border-box",
        }}>
        {/* Header */}
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          <Dialog.Title style={{ fontSize: 17, fontWeight: 700, color: "#1C1C1E", margin: 0 }}>Merchant Settings</Dialog.Title>
          <button aria-label="Close merchant settings" type="button" disabled={saving || logoSaving} onClick={onClose} style={{
            width: 28, height: 28, borderRadius: "50%", background: "#F2F2F7",
            border: "none", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center",
            color: "rgba(60,60,67,0.5)",
          }}>
            <svg width="12" height="12" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>

        {/* Store identity */}
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
            <div

              style={{
                position: "relative",
                width: 82, height: 82, borderRadius: 18,
                border: "2px dashed rgba(78,206,154,0.4)",
                background: logoPreview ? "transparent" : "#F9F9FB",
                display: "flex", alignItems: "center", justifyContent: "center",
                cursor: logoSaving ? "default" : "pointer", overflow: "hidden", flexShrink: 0,
              }}
            >
              <button type="button" aria-label="Choose store profile image" disabled={logoSaving || saving}
                onClick={() => logoInputRef.current?.click()}
                style={{ width: "100%", height: "100%", display: "grid", placeItems: "center", padding: 0, border: 0, background: "transparent", cursor: "pointer" }}>
              {logoPreview ? (
                <img src={logoPreview} alt="Logo" style={{ width: "100%", height: "100%", objectFit: "contain", borderRadius: 16 }} />
              ) : (
                <svg width="24" height="24" fill="none" viewBox="0 0 24 24" stroke="rgba(78,206,154,0.7)" strokeWidth={1.5}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M4 16l4.586-4.586a2 2 0 012.828 0L16 16m-2-2l1.586-1.586a2 2 0 012.828 0L20 14m-6-6h.01M6 20h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z" />
                </svg>
              )}
              </button>
              {logoPreview ? (
                <button
                  type="button"
                  onClick={(event) => { event.stopPropagation(); void saveLogoData(null); }}
                  disabled={saving || logoSaving}
                  aria-label="Remove logo"
                  style={{
                    position: "absolute",
                    right: 4,
                    top: 4,
                    width: 20,
                    height: 20,
                    borderRadius: "50%",
                    border: "2px solid #fff",
                    background: "#FF3B30",
                    color: "#fff",
                    cursor: logoSaving ? "default" : "pointer",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    boxShadow: "0 4px 12px rgba(255,59,48,0.25)",
                  }}
                >
                  <svg width="9" height="9" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={3.4}><path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" /></svg>
                </button>
              ) : null}
            </div>
            <div style={{ flex: 1, minWidth: 0 }}>
              <label style={{ display: "block", marginBottom: 6, fontSize: 11, fontWeight: 800, color: "rgba(60,60,67,0.5)", textTransform: "uppercase", letterSpacing: "0.08em" }}>
                Business display name
              </label>
              <input
                type="text"
                value={name}
                onChange={e => { setName(e.target.value); setError(""); setSaved(false); }}
                aria-label="Business display name"
                placeholder={DEFAULT_MERCHANT_NAME}
                maxLength={120}
                className="serapay-settings-name-input"
                style={{
                  width: "100%", height: 46, padding: "0 14px",
                  fontSize: 15, fontWeight: 600, color: "#1C1C1E",
                  background: "#F9F9FB", border: "1.5px solid rgba(60,60,67,0.12)",
                  borderRadius: 12, outline: "none", boxSizing: "border-box",
                  fontFamily: font,
                }}
              />
            </div>
          </div>
          <input
            ref={logoInputRef}
            type="file"
            accept="image/png,image/jpeg,image/webp"
            style={{ display: "none" }}
            onChange={handleLogoChange}
            disabled={logoSaving}
          />
        </div>
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <h3 style={{ fontSize: 16, fontWeight: 750, color: "#111", letterSpacing: 0, margin: 0 }}>QR Design</h3>
          <QRDesignFrame
            mode={selectedQrMode}
            style={selectedStyle}
            dotColor={dotColor}
            bgColor={bgColor}
            logo={logoPreview || undefined}
            onModeChange={(mode) => { setSelectedQrMode(mode); setError(""); setSaved(false); }}
            onStyleChange={(nextStyle) => { setSelectedStyle(nextStyle); setError(""); setSaved(false); }}
            onDotColorChange={(color) => { setDotColor(color); setError(""); setSaved(false); }}
            onBgColorChange={(color) => { setBgColor(color); setError(""); setSaved(false); }}
          />

        </div>
        {(error || (!accountReady && accountError)) ? (
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            {error ? <p role="alert" style={{ fontSize: 12, color: "#FF3B30", margin: 0 }}>{error}</p> : null}
            {!accountReady && accountError ? (
              <p style={{ fontSize: 12, color: "#FF3B30", margin: 0, lineHeight: 1.45 }}>
                {accountError}
              </p>
            ) : null}
          </div>
        ) : null}

        {/* Save button */}
        <button
          onClick={() => { if (isRetryAccountAction) onRetryAccount?.(); else void handleSave(); }}
          disabled={saveDisabled}
          className={isRetryAccountAction ? "serapay-action-danger" : "serapay-action-primary"}
          style={{
            width: "100%", minHeight: 56, borderRadius: 18,
            background: isRetryAccountAction ? "#FFF5F5" : !accountReady ? "#E8ECEA" : saved ? "#E8F8F0" : saveLooksActive ? "linear-gradient(135deg, #4ECE9A, #2FAA7D)" : "#E8ECEA",
            border: saved ? "1px solid rgba(0,168,85,0.3)" : isRetryAccountAction ? "1px solid rgba(255,59,48,0.3)" : "none",
            color: isRetryAccountAction ? "#FF3B30" : !accountReady || (!saveLooksActive && !saved) ? "rgba(60,60,67,0.45)" : saved ? "#00A855" : "#fff",
            fontSize: 16, fontWeight: 800, cursor: saveDisabled ? "default" : "pointer",
            boxShadow: saveLooksActive ? "0 8px 22px rgba(78,206,154,0.32)" : "none",
            display: "flex", alignItems: "center", justifyContent: "center", gap: 8,
            transition: "all 0.2s",
            flexShrink: 0,
          }}
        >
          {isRetryAccountAction ? "Retry Account Setup" : null}
          <span style={{ display: isRetryAccountAction ? "none" : "contents" }}>
          {!accountReady ? "Preparing Account…" : saved ? (
            <>
              <svg width="16" height="16" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
              </svg>
              Saved!
            </>
          ) : saving ? "Saving..." : "Save Changes"}
          </span>
        </button>
        </div>
      </Dialog.Content>
      {logoCropSource ? (
        <LogoCropModal
          source={logoCropSource}
          uploading={logoSaving}
          onCancel={() => setLogoCropSource(null)}
          onConfirm={saveLogoData}
          error={error}
        />
      ) : null}
      </Dialog.Portal>
    </Dialog.Root>
  );
}
