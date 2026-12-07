import { describe, expect, it } from "vitest";

import { signupMode } from "./signup-mode";

describe("signupMode", () => {
  it.each([
    [{ signupEnabled: true }, "open"],
    [{ signupEnabled: true, bootstrapSetupState: null }, "open"],
    [
      {
        signupEnabled: true,
        adminBootstrapSignupEnabled: false,
        emailEnabled: true,
        bootstrapSetupState: "available",
      },
      "open",
    ],
    [
      {
        signupEnabled: true,
        adminBootstrapSignupEnabled: false,
        emailEnabled: true,
        bootstrapSetupState: "expired",
      },
      "open",
    ],
    [{ signupEnabled: false, adminBootstrapSignupEnabled: true }, "bootstrap"],
    [
      {
        signupEnabled: false,
        adminBootstrapSignupEnabled: true,
        emailEnabled: true,
        bootstrapSetupState: "available",
      },
      "bootstrap",
    ],
    [
      {
        signupEnabled: false,
        adminBootstrapSignupEnabled: false,
        emailEnabled: false,
        bootstrapSetupState: "available",
      },
      "setup",
    ],
    [
      {
        signupEnabled: false,
        adminBootstrapSignupEnabled: true,
        emailEnabled: false,
        bootstrapSetupState: "available",
      },
      "setup",
    ],
    [
      {
        signupEnabled: true,
        adminBootstrapSignupEnabled: false,
        emailEnabled: false,
        bootstrapSetupState: "available",
      },
      "setup",
    ],
    [
      {
        signupEnabled: false,
        adminBootstrapSignupEnabled: false,
        bootstrapSetupState: "expired",
      },
      "setup",
    ],
    [{ signupEnabled: false, adminBootstrapSignupEnabled: false }, "closed"],
    [{ signupEnabled: false, bootstrapSetupState: null }, "closed"],
    [{}, "closed"],
    [{ forceSso: true, signupEnabled: true }, "sso"],
    [{ forceSso: true, adminBootstrapSignupEnabled: true }, "sso"],
    [{ forceSso: true, bootstrapSetupState: "available" }, "sso"],
  ] as const)("%o is %s", (config, mode) => {
    expect(signupMode(config)).toBe(mode);
  });
});
