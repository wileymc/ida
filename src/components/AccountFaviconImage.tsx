import type { ImgHTMLAttributes, ReactNode } from "react";
import { useAccountLogoImage } from "../hooks/useAccountLogoImage";

type AccountFaviconImageProps = Omit<
  ImgHTMLAttributes<HTMLImageElement>,
  "src" | "onLoad" | "onError"
> & {
  domain: string | null | undefined;
  fallback?: ReactNode;
  requestSize: number;
};

/**
 * The only browser image surface for domain favicons. Requests, retries and
 * durable caching stay centralized in useAccountLogoImage.
 */
export function AccountFaviconImage({
  domain,
  fallback = null,
  requestSize,
  decoding = "async",
  loading = "lazy",
  ...imageProps
}: AccountFaviconImageProps) {
  const { logoUrl, hasError, handleLoad, handleError } = useAccountLogoImage(
    domain,
    requestSize,
  );

  if (!logoUrl || hasError) return <>{fallback}</>;

  return (
    <img
      {...imageProps}
      src={logoUrl}
      decoding={decoding}
      loading={loading}
      onLoad={handleLoad}
      onError={handleError}
    />
  );
}
