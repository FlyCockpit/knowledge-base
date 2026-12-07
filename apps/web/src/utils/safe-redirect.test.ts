import { describe, expect, it } from "vitest";

import { safeRedirectTo } from "./safe-redirect";

describe("safeRedirectTo", () => {
  it("allows in-locale app destinations and falls back to APP_HOME for auth/setup/external targets", () => {
    expect(safeRedirectTo("/en-US/admin", "en-US")).toBe("/en-US/admin");
    expect(safeRedirectTo("/en-US/kbs/abc?tab=docs", "en-US")).toBe("/en-US/kbs/abc?tab=docs");
    expect(safeRedirectTo("/en-US/login", "en-US")).toBe("/en-US/kbs");
    expect(safeRedirectTo("/en-US/signup", "en-US")).toBe("/en-US/kbs");
    expect(safeRedirectTo("/en-US/setup", "en-US")).toBe("/en-US/kbs");
    expect(safeRedirectTo("/en-US/setup?redirectTo=%2Fen-US%2Fadmin", "en-US")).toBe("/en-US/kbs");
    expect(safeRedirectTo("https://evil.example/en-US/kbs", "en-US")).toBe("/en-US/kbs");
    expect(safeRedirectTo("/es-MX/kbs", "en-US")).toBe("/en-US/kbs");
    expect(safeRedirectTo(undefined, "en-US")).toBe("/en-US/kbs");
  });
});
