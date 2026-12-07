import { describe, expect, it } from "vitest";
import {
  applyTwoFactorTotpBranding,
  resolveTwoFactorTotpBranding,
  TWO_FACTOR_LOGO_PATH,
} from "./two-factor-totp-uri.js";

describe("two-factor TOTP URI branding", () => {
  it("resolves the deployment display name and public 512px logo URL", () => {
    expect(
      resolveTwoFactorTotpBranding({
        appName: "KnowledgeBase",
        webOrigin: "https://kb.example.test/subpath?ignored=1",
      }),
    ).toEqual({
      issuer: "KnowledgeBase",
      imageUrl: `https://kb.example.test${TWO_FACTOR_LOGO_PATH}`,
    });
  });

  it("sets issuer label, issuer param, and URL-encoded image param while preserving secret/digits/period", () => {
    const branding = resolveTwoFactorTotpBranding({
      appName: "Acme & Docs?",
      webOrigin: "https://docs.acme.example",
    });
    const raw =
      "otpauth://totp/knowledge-base:user%40acme.example?secret=JBSWY3DPEHPK3PXP&issuer=knowledge-base&digits=6&period=30";

    const branded = applyTwoFactorTotpBranding(raw, branding);
    const parsed = new URL(branded);

    expect(parsed.protocol).toBe("otpauth:");
    expect(parsed.host).toBe("totp");
    expect(parsed.pathname).toBe(
      `/${encodeURIComponent("Acme & Docs?")}:${encodeURIComponent("user@acme.example")}`,
    );
    expect(parsed.searchParams.get("secret")).toBe("JBSWY3DPEHPK3PXP");
    expect(parsed.searchParams.get("digits")).toBe("6");
    expect(parsed.searchParams.get("period")).toBe("30");
    expect(parsed.searchParams.get("issuer")).toBe("Acme & Docs?");
    expect(parsed.searchParams.get("image")).toBe("https://docs.acme.example/pwa-512x512.png");
    // Query values must be properly URL-encoded in the serialized URI.
    expect(branded).toContain("issuer=Acme+%26+Docs%3F");
    expect(branded).toContain("image=https%3A%2F%2Fdocs.acme.example%2Fpwa-512x512.png");
    expect(branded).not.toContain("knowledge-base");
  });

  it("handles bare account labels without an issuer prefix and preserves percent-encoded colons in issuers", () => {
    const branding = resolveTwoFactorTotpBranding({
      appName: "Northwind: KB",
      webOrigin: "https://kb.northwind.example",
    });

    const fromBare = applyTwoFactorTotpBranding(
      "otpauth://totp/alice%40northwind.example?secret=ABCDEF",
      branding,
    );
    const parsedBare = new URL(fromBare);
    expect(parsedBare.pathname).toBe("/Northwind%3A%20KB:alice%40northwind.example");
    expect(parsedBare.searchParams.get("issuer")).toBe("Northwind: KB");
    expect(parsedBare.searchParams.get("image")).toBe(
      "https://kb.northwind.example/pwa-512x512.png",
    );

    // Re-branding an already percent-encoded colon issuer preserves the account part.
    const rebranded = applyTwoFactorTotpBranding(fromBare, {
      issuer: "KnowledgeBase",
      imageUrl: "https://kb.northwind.example/pwa-512x512.png",
    });
    expect(new URL(rebranded).pathname).toBe("/KnowledgeBase:alice%40northwind.example");
  });

  it("returns non-TOTP or unparseable URIs unchanged", () => {
    const branding = resolveTwoFactorTotpBranding({
      appName: "KnowledgeBase",
      webOrigin: "https://kb.example.test",
    });
    expect(applyTwoFactorTotpBranding("not a url", branding)).toBe("not a url");
    expect(applyTwoFactorTotpBranding("https://kb.example.test/foo", branding)).toBe(
      "https://kb.example.test/foo",
    );
    expect(applyTwoFactorTotpBranding("otpauth://hotp/kb:u?secret=A", branding)).toBe(
      "otpauth://hotp/kb:u?secret=A",
    );
  });
});
