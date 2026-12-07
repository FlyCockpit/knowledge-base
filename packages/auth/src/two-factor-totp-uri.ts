export const TWO_FACTOR_LOGO_PATH = "/pwa-512x512.png";

export interface TwoFactorTotpBranding {
  issuer: string;
  imageUrl: string;
}

/**
 * Resolve the deployment's TOTP branding from its configured display name and
 * public web origin (`CORS_ORIGIN || BETTER_AUTH_URL`). Single source of truth
 * for both the `otpauth://` issuer/label and the `image` icon URL.
 */
export function resolveTwoFactorTotpBranding(input: {
  appName: string;
  webOrigin: string;
}): TwoFactorTotpBranding {
  const origin = new URL(input.webOrigin).origin;
  return {
    issuer: input.appName,
    imageUrl: new URL(TWO_FACTOR_LOGO_PATH, origin).href,
  };
}

/**
 * Post-process a Better Auth `otpauth://totp/...` URI so its label, `issuer`,
 * and `image` query parameters always reflect the deployment's configured
 * branding with proper URL encoding. Non-TOTP or unparseable values are
 * returned unchanged.
 */
export function applyTwoFactorTotpBranding(
  totpURI: string,
  branding: TwoFactorTotpBranding,
): string {
  if (!URL.canParse(totpURI)) return totpURI;
  const parsed = new URL(totpURI);
  if (parsed.protocol !== "otpauth:" || parsed.host.toLowerCase() !== "totp") {
    return totpURI;
  }
  const rawLabel = parsed.pathname.replace(/^\/+/, "");
  const colonIndex = rawLabel.indexOf(":");
  const encodedAccount = colonIndex >= 0 ? rawLabel.slice(colonIndex + 1) : rawLabel;
  const params = new URLSearchParams(parsed.search);
  params.set("issuer", branding.issuer);
  params.set("image", branding.imageUrl);
  const encodedIssuer = encodeURIComponent(branding.issuer);
  const label = encodedAccount ? `${encodedIssuer}:${encodedAccount}` : encodedIssuer;
  return `otpauth://totp/${label}?${params.toString()}`;
}
