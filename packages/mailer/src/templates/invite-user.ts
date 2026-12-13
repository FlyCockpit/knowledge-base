/**
 * Renders the admin-invitation message.
 *
 * Layout (table-based inline-CSS HTML) is identical across locales — only the
 * visible strings come from the JSON bundles. The `{{name}}` placeholder in
 * the body is interpolated AFTER HTML-escaping the user-supplied name so a
 * `<script>` in someone's display name can't break out into the markup.
 */
import enBundle from "../locales/en-US/invite-user.json" with { type: "json" };
import esBundle from "../locales/es-MX/invite-user.json" with { type: "json" };
import { type MailerLocale, resolveMailerLocale } from "../locales/index.js";
import { escapeHtml, safeHref } from "./html.js";

const BUNDLES = {
  "en-US": enBundle,
  "es-MX": esBundle,
} satisfies Record<MailerLocale, typeof enBundle>;

function interpolate(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_, key) => {
    return Object.hasOwn(vars, key) ? vars[key]! : `{{${key}}}`;
  });
}

export interface RenderInviteUserArgs {
  /** Display name for greeting. HTML-escaped before interpolation. */
  name: string;
  /** Email address. HTML-escaped before insertion into the body. */
  email: string;
  /**
   * Absolute one-time URL that lands on the recipient's localized
   * set-password page. Using it also verifies the address. No password is
   * ever mailed.
   */
  setPasswordUrl: string;
  /** Hours until the link expires. */
  expiresInHours: number;
  /** BCP-47 locale tag. Falls back to en-US if unsupported. */
  locale: string;
}

export interface RenderInviteUserResult {
  subject: string;
  html: string;
}

export function renderInviteUser(args: RenderInviteUserArgs): RenderInviteUserResult {
  const locale = resolveMailerLocale(args.locale);
  const bundle = BUNDLES[locale];

  const subject = bundle.subject || enBundle.subject;
  const heading = bundle.heading || enBundle.heading;
  const bodyTemplate = bundle.body || enBundle.body;
  const emailLabel = bundle.emailLabel || enBundle.emailLabel;
  const cta = bundle.cta || enBundle.cta;
  const expiry = interpolate(bundle.expiry || enBundle.expiry, {
    hours: String(Math.max(1, Math.floor(args.expiresInHours))),
  });
  const ignoreFooter = bundle.ignoreFooter || enBundle.ignoreFooter;

  const safeName = escapeHtml(args.name);
  const safeEmail = escapeHtml(args.email);
  const href = safeHref(args.setPasswordUrl);
  const greeting = interpolate(bodyTemplate, { name: safeName });

  const html = `<!DOCTYPE html>
<html lang="${locale}">
<head><meta charset="utf-8" /></head>
<body style="margin:0;padding:0;background:#f4f4f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f4f4f5;padding:40px 0">
    <tr><td align="center">
      <table width="480" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:8px;padding:40px;max-width:480px">
        <tr><td>
          <h1 style="margin:0 0 16px;font-size:22px;color:#18181b">${heading}</h1>
          <p style="margin:0 0 16px;font-size:15px;color:#52525b;line-height:1.5">
            ${greeting}
          </p>
          <p style="margin:0 0 8px;font-size:13px;color:#71717a">${emailLabel}</p>
          <p style="margin:0 0 16px;font-size:15px;color:#18181b;font-family:ui-monospace,Menlo,Monaco,monospace">${safeEmail}</p>
          <p style="margin:0 0 24px;text-align:center">
            <a href="${href}" style="display:inline-block;padding:12px 32px;background:#18181b;color:#ffffff;font-size:15px;font-weight:600;text-decoration:none;border-radius:6px">
              ${cta}
            </a>
          </p>
          <p style="margin:0 0 16px;font-size:13px;color:#71717a;line-height:1.5">
            ${expiry}
          </p>
          <p style="margin:0;font-size:13px;color:#a1a1aa;line-height:1.5">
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
