import { Button } from "@knowledge-base/ui/components/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@knowledge-base/ui/components/card";
import { toast } from "@knowledge-base/ui/components/sileo";
import { Skeleton } from "@knowledge-base/ui/components/skeleton";
import { TextField } from "@knowledge-base/ui/components/text-field";
import { useForm } from "@tanstack/react-form";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { KeyRound, ShieldCheck, ShieldOff } from "lucide-react";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import z from "zod";

import { OneTimeCodeField, PlainField } from "@/components/auth/plain-field";
import { TwoFactorPasswordConfirm } from "@/components/auth/two-factor-password-confirm";
import { TwoFactorSetupDetails } from "@/components/two-factor-setup-details";
import { createDisableTwoFactorRunner } from "@/hooks/use-disable-two-factor";
import { useTwoFactorEnrollment } from "@/hooks/use-two-factor-enrollment";
import { authClient } from "@/lib/auth-client";
import { setServerFieldError } from "@/lib/form-server-error";
import { pageHead } from "@/lib/page-title";
import { newPasswordSchema, PASSWORD_MIN_LENGTH } from "@/lib/password-policy";
import { friendly, isRateLimit } from "@/utils/friendly-error";
import { orpc } from "@/utils/orpc";

export const Route = createFileRoute("/$lang/_app/_auth/settings/security")({
  staticData: { pendingShape: "form" },
  head: ({ match }) =>
    pageHead(
      match.context.i18n.t("settings:navSecurity"),
      match.context.i18n.t("nav:items.settings"),
    ),
  component: SecuritySettings,
});

function SecuritySettings() {
  const { session } = Route.useRouteContext();
  const has2FA = session.user.twoFactorEnabled === true;
  const { t } = useTranslation("settings");

  return (
    <div className="space-y-6">
      <PasswordSection />
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            {has2FA ? (
              <ShieldCheck className="size-5 text-green-500" />
            ) : (
              <ShieldOff className="size-5 text-muted-foreground" />
            )}
            {t("security.twoFactorTitle")}
          </CardTitle>
          <CardDescription>
            {has2FA ? t("security.enabledDescription") : t("security.disabledDescription")}
          </CardDescription>
        </CardHeader>
        <CardContent>{has2FA ? <Disable2FASection /> : <Enable2FASection />}</CardContent>
      </Card>
    </div>
  );
}

function PasswordSection() {
  const { t } = useTranslation(["settings", "common"]);
  const {
    data: capabilities,
    isPending,
    isError,
    refetch,
  } = useQuery(orpc.auth.passwordCapabilities.queryOptions());

  if (isPending) {
    return <PasswordCardSkeleton />;
  }

  if (isError) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>{t("settings:security.passwordTitle")}</CardTitle>
          <CardDescription>{t("settings:security.passwordLoadError")}</CardDescription>
        </CardHeader>
        <CardContent>
          <Button variant="outline" className="min-h-[44px]" onClick={() => refetch()}>
            {t("common:actions.tryAgain")}
          </Button>
        </CardContent>
      </Card>
    );
  }

  if (!capabilities.canChangePassword) {
    return null;
  }

  return <ChangePasswordCard />;
}

function PasswordCardSkeleton() {
  return (
    <Card>
      <CardHeader>
        <Skeleton className="h-5 w-40" />
        <Skeleton className="h-4 w-full max-w-md" />
      </CardHeader>
      <CardContent className="max-w-lg space-y-4">
        {["current", "new", "confirm"].map((field) => (
          <div key={field} className="space-y-2">
            <Skeleton className="h-4 w-32" />
            <Skeleton className="h-8 max-md:min-h-11 w-full" />
          </div>
        ))}
        <Skeleton className="h-8 max-md:min-h-11 w-36" />
      </CardContent>
    </Card>
  );
}

function ChangePasswordCard() {
  const { t } = useTranslation(["settings", "validation", "auth"]);
  const currentPasswordInput = useRef<HTMLInputElement>(null);

  const form = useForm({
    defaultValues: {
      currentPassword: "",
      newPassword: "",
      confirmPassword: "",
    },
    validators: {
      onSubmit: z
        .object({
          currentPassword: z.string().min(1),
          // The same length rule Better-Auth enforces (lib/password-policy.ts).
          newPassword: newPasswordSchema(),
          confirmPassword: z.string().min(1),
        })
        .refine((values) => values.newPassword === values.confirmPassword, {
          message: t("validation:passwordsMustMatch"),
          path: ["confirmPassword"],
        }),
    },
    onSubmit: async ({ value }) => {
      try {
        const result = await authClient.changePassword({
          currentPassword: value.currentPassword,
          newPassword: value.newPassword,
          revokeOtherSessions: true,
        });

        if (result.error) {
          if (result.error.code === "INVALID_PASSWORD") {
            // About the current password: say it under that field.
            setServerFieldError(
              form,
              "currentPassword",
              t("settings:security.currentPasswordMismatch"),
            );
            currentPasswordInput.current?.focus();
            currentPasswordInput.current?.select();
            return;
          }
          toast.error(
            isRateLimit(result.error)
              ? friendly(result.error, t("settings:security.passwordChangeError"))
              : t("settings:security.passwordChangeError"),
          );
          return;
        }

        toast.success(t("settings:security.passwordChangedSuccess"));
        form.reset();
      } catch (error) {
        toast.error(
          isRateLimit(error)
            ? friendly(error, t("settings:security.passwordChangeError"))
            : t("settings:security.passwordChangeError"),
        );
      }
    },
  });

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <KeyRound aria-hidden="true" className="size-5 text-muted-foreground" />
          {t("settings:security.passwordTitle")}
        </CardTitle>
        <CardDescription>{t("settings:security.passwordDescription")}</CardDescription>
      </CardHeader>
      <CardContent className="max-w-lg">
        <form
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            event.stopPropagation();
            form.handleSubmit();
          }}
        >
          <form.Field name="currentPassword">
            {(field) => (
              <TextField
                field={field}
                ref={currentPasswordInput}
                label={t("settings:security.currentPasswordLabel")}
                type="password"
                autoComplete="current-password"
                inputClassName="autofill:shadow-[inset_0_0_0px_1000px_var(--color-background)]"
              />
            )}
          </form.Field>

          <form.Field name="newPassword">
            {(field) => (
              <TextField
                field={field}
                label={t("settings:security.newPasswordLabel")}
                description={t("auth:fields.passwordRule", { min: PASSWORD_MIN_LENGTH })}
                type="password"
                autoComplete="new-password"
                inputClassName="autofill:shadow-[inset_0_0_0px_1000px_var(--color-background)]"
              />
            )}
          </form.Field>

          <form.Field name="confirmPassword">
            {(field) => (
              <TextField
                field={field}
                label={t("settings:security.confirmPasswordLabel")}
                type="password"
                autoComplete="new-password"
                inputClassName="autofill:shadow-[inset_0_0_0px_1000px_var(--color-background)]"
              />
            )}
          </form.Field>

          <p className="text-sm text-muted-foreground">
            {t("settings:security.passwordSessionRevocation")}
          </p>

          <form.Subscribe
            selector={(state) => ({
              canSubmit: state.canSubmit,
              isSubmitting: state.isSubmitting,
            })}
          >
            {({ canSubmit, isSubmitting }) => (
              <Button type="submit" className="min-h-[44px]" disabled={!canSubmit || isSubmitting}>
                {isSubmitting
                  ? t("settings:security.changingPassword")
                  : t("settings:security.changePassword")}
              </Button>
            )}
          </form.Subscribe>
        </form>
      </CardContent>
    </Card>
  );
}

function Enable2FASection() {
  const { t } = useTranslation(["settings", "auth", "common"]);
  // The passwordless hint is only true when SSO is on.
  const { data: config } = useQuery(orpc.appConfig.queryOptions());
  const enrollment = useTwoFactorEnrollment({
    logScope: "settings.security",
    messages: {
      startFailed: t("settings:security.couldNotStartSetup"),
      enabled: t("settings:security.enabledSuccess"),
      invalidCode: t("auth:errors.invalidTotp"),
      invalidPassword: t("auth:errors.invalidPassword"),
    },
  });
  const { step, password, setPassword, verifyCode, setVerifyCode, isLoading } = enrollment;
  // A way back from every step, not only the first.
  const cancel = (
    <Button className="min-h-[44px]" variant="ghost" onClick={enrollment.cancel}>
      {t("common:actions.cancel")}
    </Button>
  );

  if (step === "start") {
    return (
      <Button className="min-h-[44px]" onClick={enrollment.begin}>
        {t("settings:security.enable2FA")}
      </Button>
    );
  }

  if (step === "password") {
    return (
      <div className="space-y-4 max-w-sm">
        <TwoFactorPasswordConfirm
          id="confirm-password"
          prompt={t("settings:security.confirmPasswordPrompt")}
          ssoEnabled={config?.ssoEnabled === true}
          password={password}
          error={enrollment.passwordError}
          inputRef={enrollment.passwordRef}
          onPasswordChange={setPassword}
          onSubmit={enrollment.enroll}
        />
        <div className="flex gap-2">
          <Button className="min-h-[44px]" onClick={enrollment.enroll} disabled={isLoading}>
            {isLoading ? t("auth:twoFactor.settingUp") : t("auth:twoFactor.continue")}
          </Button>
          {cancel}
        </div>
      </div>
    );
  }

  if (step === "secret") {
    return (
      <div className="space-y-4 max-w-sm">
        <TwoFactorSetupDetails
          backupCodes={enrollment.backupCodes}
          backupCodesLabel={t("settings:security.saveBackupCodes")}
          manualPrompt={t("settings:security.addKeyToApp")}
          qrPrompt={t("settings:security.scanQrPrompt")}
          totpURI={enrollment.totpURI}
        />

        <div className="flex gap-2">
          <Button className="min-h-[44px]" onClick={enrollment.confirmSaved}>
            {t("settings:security.savedBackupCodes")}
          </Button>
          {cancel}
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-4 max-w-sm">
      <p className="text-sm text-muted-foreground">{t("settings:security.verifyPrompt")}</p>
      <OneTimeCodeField
        id="setup-verify-code"
        label={t("auth:fields.verificationCode")}
        value={verifyCode}
        error={enrollment.codeError}
        inputRef={enrollment.codeRef}
        onValueChange={setVerifyCode}
        onComplete={enrollment.verify}
      />
      <div className="flex gap-2">
        <Button
          className="min-h-[44px]"
          onClick={enrollment.verify}
          disabled={verifyCode.length !== 6 || isLoading}
        >
          {isLoading ? t("auth:twoFactor.verifying") : t("settings:security.verifyAndEnable")}
        </Button>
        {cancel}
      </div>
    </div>
  );
}

function Disable2FASection() {
  const [showConfirm, setShowConfirm] = useState(false);
  const [password, setPassword] = useState("");
  const [isLoading, setIsLoading] = useState(false);
  // Wrong password / rate limit are said under the field and clear on the next
  // edit; anything else is a toast — see docs/ui.md § Server errors on a field
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const passwordInput = useRef<HTMLInputElement>(null);
  const { t } = useTranslation(["settings", "auth", "common"]);
  // The request lifecycle lives in `createDisableTwoFactorRunner` (unit-tested
  // in -security.test.tsx); this keeps only the React state it drives.
  const runner = useRef(
    createDisableTwoFactorRunner({
      disable: (input) => authClient.twoFactor.disable(input),
      setLoading: setIsLoading,
      fieldError: setPasswordError,
      toastError: toast.error,
      toastSuccess: toast.success,
      logError: (tag, error) => console.error(tag, error),
      reload: () => window.location.reload(),
      focusPassword: () => {
        passwordInput.current?.focus();
        passwordInput.current?.select();
      },
    }),
  ).current;

  const handleDisable = () => {
    void runner.submit(password, {
      couldNotDisable: t("settings:security.couldNotDisable"),
      mismatch: t("settings:security.currentPasswordMismatch"),
      disabledSuccess: t("settings:security.disabledSuccess"),
    });
  };

  if (!showConfirm) {
    return (
      <Button className="min-h-[44px]" variant="outline" onClick={() => setShowConfirm(true)}>
        {t("settings:security.disable2FA")}
      </Button>
    );
  }

  return (
    <div className="space-y-4 max-w-sm">
      <p className="text-sm text-muted-foreground">{t("settings:security.disablePrompt")}</p>
      <PlainField
        id="disable-password"
        label={t("auth:fields.password")}
        type="password"
        autoComplete="current-password"
        value={password}
        error={passwordError}
        inputRef={passwordInput}
        onChange={(e) => {
          setPassword(e.target.value);
          if (passwordError) setPasswordError(null);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") handleDisable();
        }}
      />
      <div className="flex gap-2">
        <Button
          className="min-h-[44px]"
          variant="destructive"
          onClick={handleDisable}
          disabled={!password || isLoading}
        >
          {isLoading ? t("settings:security.disabling") : t("settings:security.disable")}
        </Button>
        <Button
          className="min-h-[44px]"
          variant="ghost"
          onClick={() => {
            setPasswordError(null);
            setShowConfirm(false);
          }}
        >
          {t("common:actions.cancel")}
        </Button>
      </div>
    </div>
  );
}
