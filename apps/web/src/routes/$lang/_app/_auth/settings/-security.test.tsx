import { describe, expect, it, vi } from "vitest";

import { createDisableTwoFactorRunner } from "@/hooks/use-disable-two-factor";

/**
 * The request lifecycle of disabling 2FA, as the section wires it: Enter in
 * the password field and the Disable button both call `submit`, so it stays
 * single-flight and refuses to send without a password. A wrong password and a
 * rate limit are said under the field (focus, text selected, no toast) and
 * clear on the next edit; anything else is a toast only. The rendered wiring
 * (PlainField's aria-invalid / aria-describedby / role=alert with
 * `id="disable-password"` + `current-password`) is covered by
 * components/auth/plain-field.test.tsx, which the section composes.
 */
function makeDeps() {
  const calls = {
    disable: vi.fn(),
    setLoading: vi.fn(),
    fieldError: vi.fn(),
    toastError: vi.fn(),
    toastSuccess: vi.fn(),
    logError: vi.fn(),
    reload: vi.fn(),
    focusPassword: vi.fn(),
  };
  const runner = createDisableTwoFactorRunner(calls);
  return { calls, runner };
}

const MESSAGES = {
  couldNotDisable: "Couldn't disable 2FA. Try again.",
  mismatch: "Your current password doesn't match.",
  disabledSuccess: "Two-factor authentication disabled",
};

describe("createDisableTwoFactorRunner", () => {
  it("sends the disable request and reloads on success", async () => {
    const { calls, runner } = makeDeps();
    calls.disable.mockResolvedValue({ error: undefined });
    await runner.submit("correct horse", MESSAGES);
    expect(calls.disable).toHaveBeenCalledWith({ password: "correct horse" });
    expect(calls.toastSuccess).toHaveBeenCalledWith(MESSAGES.disabledSuccess);
    expect(calls.reload).toHaveBeenCalledOnce();
    expect(calls.setLoading).toHaveBeenNthCalledWith(1, true);
    expect(calls.setLoading).toHaveBeenNthCalledWith(2, false);
    expect(calls.fieldError).not.toHaveBeenCalled();
    expect(calls.toastError).not.toHaveBeenCalled();
  });

  it("does not send without a password (Enter with an empty field)", async () => {
    const { calls, runner } = makeDeps();
    await runner.submit("", MESSAGES);
    expect(calls.disable).not.toHaveBeenCalled();
    expect(calls.setLoading).not.toHaveBeenCalled();
  });

  it("stays single-flight: a second submit while one is pending is dropped", async () => {
    const { calls, runner } = makeDeps();
    let release: ((value: { error?: undefined }) => void) | undefined;
    calls.disable.mockImplementation(
      () => new Promise((resolve) => (release = resolve)) as Promise<{ error?: undefined }>,
    );
    const first = runner.submit("correct horse", MESSAGES);
    await runner.submit("second", MESSAGES);
    release?.({ error: undefined });
    await first;
    expect(calls.disable).toHaveBeenCalledOnce();
    expect(calls.disable).toHaveBeenCalledWith({ password: "correct horse" });
  });

  it("says a wrong password under the field with focus, never a toast", async () => {
    const { calls, runner } = makeDeps();
    calls.disable.mockResolvedValue({ error: { status: 400, code: "INVALID_PASSWORD" } });
    await runner.submit("wrong horse", MESSAGES);
    expect(calls.fieldError).toHaveBeenCalledWith(MESSAGES.mismatch);
    expect(calls.focusPassword).toHaveBeenCalledOnce();
    expect(calls.toastError).not.toHaveBeenCalled();
    expect(calls.reload).not.toHaveBeenCalled();
    expect(calls.setLoading).toHaveBeenLastCalledWith(false);
  });

  it("says a rate limit under the field through friendly copy, no toast", async () => {
    const { calls, runner } = makeDeps();
    calls.disable.mockResolvedValue({
      error: { status: 429, code: "TOO_MANY_REQUESTS" },
    });
    await runner.submit("correct horse", MESSAGES);
    // `friendly` runs through the app i18n singleton, whose eager default
    // locale bundles resolve in vitest — assert the real mapped copy.
    expect(calls.fieldError).toHaveBeenCalledWith(
      "Too many attempts. Please wait a few minutes and try again.",
    );
    expect(calls.focusPassword).toHaveBeenCalledOnce();
    expect(calls.toastError).not.toHaveBeenCalled();
  });

  it("keeps a toast for any other failure and never blames the field", async () => {
    const { calls, runner } = makeDeps();
    calls.disable.mockResolvedValue({ error: { status: 500, code: "INTERNAL_SERVER_ERROR" } });
    await runner.submit("correct horse", MESSAGES);
    expect(calls.toastError).toHaveBeenCalledWith(MESSAGES.couldNotDisable);
    expect(calls.fieldError).not.toHaveBeenCalled();
    expect(calls.focusPassword).not.toHaveBeenCalled();

    calls.disable.mockReset();
    calls.disable.mockRejectedValue(new TypeError("Failed to fetch"));
    await runner.submit("correct horse", MESSAGES);
    expect(calls.toastError).toHaveBeenCalledWith(MESSAGES.couldNotDisable);
    expect(calls.fieldError).not.toHaveBeenCalled();
  });

  it("recovers after a failure: the next submit goes out once", async () => {
    const { calls, runner } = makeDeps();
    calls.disable
      .mockResolvedValueOnce({ error: { status: 400, code: "INVALID_PASSWORD" } })
      .mockResolvedValueOnce({ error: undefined });
    await runner.submit("wrong horse", MESSAGES);
    await runner.submit("correct horse", MESSAGES);
    expect(calls.disable).toHaveBeenCalledTimes(2);
    expect(calls.toastSuccess).toHaveBeenCalledWith(MESSAGES.disabledSuccess);
  });
});
