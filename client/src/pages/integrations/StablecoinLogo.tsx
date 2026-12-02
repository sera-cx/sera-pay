import React, { useState } from "react";
import { defaultTokenArtwork, bundledTokenArtwork } from "@/lib/token-artwork";

type StablecoinLogoProps = {
  symbol: string;
  className?: string;
  style?: React.CSSProperties;
  fallbackClassName?: string;
  loading?: "lazy" | "eager";
};

export function StablecoinLogo(props: StablecoinLogoProps) {
  const src = bundledTokenArtwork(props.symbol) ?? defaultTokenArtwork;
  return <TokenImage key={src} {...props} src={src} />;
}

function TokenImage({
  src,
  symbol,
  className,
  style,
  fallbackClassName,
  loading,
}: StablecoinLogoProps & { src: string }) {
  const [image, setImage] = useState<string | null>(src);
  if (image) {
    return (
      <img
        src={image}
        alt={`${symbol} logo`}
        className={className}
        style={style}
        loading={loading}
        decoding="async"
        referrerPolicy="no-referrer"
        onError={() =>
          setImage(image === defaultTokenArtwork ? null : defaultTokenArtwork)
        }
      />
    );
  }
  return (
    <span
      className={fallbackClassName || className}
      style={style}
      role="img"
      aria-label={`${symbol} logo unavailable`}
    >
      {symbol.slice(0, 2).toUpperCase()}
    </span>
  );
}
