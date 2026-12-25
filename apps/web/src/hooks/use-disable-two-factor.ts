import { friendly, isRateLimit } from "@/utils/friendly-error";

/**
 * The request side of disabling two-factor authentication, free of React so it
 * is unit-testable — the same shape `createTwoFactorEnrollmentRunner` (this
 * directory) uses for enabling it. The section on the security settings page
 * keeps only the React state this drives.
 *
 * Enter in the password field and the Disable button both land in
 * {@link createDisableTwoFactorRunner|`submit`}, so it stays single-flight and
 * refuses to send without a password (the button is disabled for the same
 * reason, but Enter is not).
 *
 * A wrong password is said under the field (focus, text selected) and a rate
 * limit is said there too through `friendly()` — the typed password is not the
 * problem, so it stays. Both clear on the next edit or Cancel. Any other
 * failure is not the field's fault: a toast only.
 */
export type DisableTwoFactorMessages = {
  couldNotDisable: string;
  mismatch: string;
  disabledSuccess: string;
};

export function createDisableTwoFactorRunner(deps: {
  disable: (input: { password: string }) => Promise<{ error?: unknown }>;
  setLoading: (loading: boolean) => void;
  /** The server's answer about the password, shown under it. */
  fieldError: (message: string | null) => void;
  toastError: (message: string) => void;
  toastSuccess: (message: string) => void;
  logError: (tag: string, error: unknown) => void;
  reload: () => void;
  /** Focus + select the password so a rejected one can be retyped. */
  focusPassword: () => void;
}) {
  let inFlight = false;
  return {
    async submit(password: string, messages: DisableTwoFactorMessages): Promise<void> {
      if (inFlight || !password) return;
      inFlight = true;
      deps.setLoading(true);
      try {
        const result = await deps.disable({ password });
        if (result.error) {
          deps.logError("[settings.security.twoFactor.disable]", result.error);
          if (
            result.error &&
            typeof result.error === "object" &&
            "code" in result.error &&
            result.error.code === "INVALID_PASSWORD"
          ) {
            // The same answer as ChangePasswordCard's current password.
            deps.fieldError(messages.mismatch);
            deps.focusPassword();
            return;
          }
          if (isRateLimit(result.error)) {
            deps.fieldError(friendly(result.error, messages.couldNotDisable));
            deps.focusPassword();
            return;
          }
          deps.toastError(messages.couldNotDisable);
          return;
        }
        deps.toastSuccess(messages.disabledSuccess);
        deps.reload();
      } catch (error) {
        deps.logError("[settings.security.twoFactor.disable]", error);
        deps.toastError(messages.couldNotDisable);
      } finally {
        inFlight = false;
        deps.setLoading(false);
      }
    },
  };
}
