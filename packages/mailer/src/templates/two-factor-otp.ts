/**
 * Renders the two-factor one-time-code (email OTP) message.
 *
 * Layout (table-based inline-CSS HTML) is identical across locales — only the
 * visible strings come from the JSON bundles. The `<html lang="...">`
 * attribute reflects the recipient's locale so screen readers and RTL email
 * clients route through the right pipeline.
 *
 * Unlike verify-email, there is no clickable CTA: the body prominently renders
 * the OTP code itself, which the user types back into the login challenge.
 */
import enBundle from "../locales/en-US/two-factor-otp.json" with { type: "json" };
import esBundle from "../locales/es-MX/two-factor-otp.json" with { type: "json" };
import { type MailerLocale, resolveMailerLocale } from "../locales/index.js";
import { escapeHtml } from "./html.js";

const BUNDLES = {
  "en-US": enBundle,
  "es-MX": esBundle,
} satisfies Record<MailerLocale, typeof enBundle>;

export interface RenderTwoFactorOtpArgs {
  otp: string;
  locale: string;
}

export interface RenderTwoFactorOtpResult {
  subject: string;
  html: string;
}

export function renderTwoFactorOtp(args: RenderTwoFactorOtpArgs): RenderTwoFactorOtpResult {
  const locale = resolveMailerLocale(args.locale);
  const bundle = BUNDLES[locale];

  // Per-key fallback to en-US so a partially-translated bundle never ships an
  // empty subject line or a blank heading.
  const subject = bundle.subject || enBundle.subject;
  const heading = bundle.heading || enBundle.heading;
  const body = bundle.body || enBundle.body;
  const ignoreFooter = bundle.ignoreFooter || enBundle.ignoreFooter;
  const otp = escapeHtml(args.otp);

  const html = `<!DOCTYPE html>
<html lang="${locale}">
<head><meta charset="utf-8" /></head>
<body style="margin:0;padding:0;background:#f4f4f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f4f4f5;padding:40px 0">
    <tr><td align="center">
      <table width="480" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:8px;padding:40px;max-width:480px">
        <tr><td style="text-align:center">
          <h1 style="margin:0 0 16px;font-size:22px;color:#18181b">${heading}</h1>
          <p style="margin:0 0 24px;font-size:15px;color:#52525b;line-height:1.5">
            ${body}
          </p>
          <div style="display:inline-block;padding:12px 32px;background:#f4f4f5;color:#18181b;font-size:28px;font-weight:700;letter-spacing:8px;border-radius:6px;font-family:'SFMono-Regular',Consolas,'Liberation Mono',Menlo,monospace">
            ${otp}
          </div>
          <p style="margin:24px 0 0;font-size:13px;color:#a1a1aa;line-height:1.5">
            ${ignoreFooter}
          </p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;

  return { subject, html };
}
