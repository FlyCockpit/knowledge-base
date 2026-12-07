import { Button, buttonVariants } from "@knowledge-base/ui/components/button";
import { toast } from "@knowledge-base/ui/components/sileo";
import { TextField } from "@knowledge-base/ui/components/text-field";
import { cn } from "@knowledge-base/ui/lib/utils";
import { useForm } from "@tanstack/react-form";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link, redirect, useNavigate } from "@tanstack/react-router";
import { Terminal } from "lucide-react";
import { type ReactNode, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import z from "zod";

import { AuthConfigGate } from "@/components/auth/auth-config-gate";
import { AuthCard } from "@/components/auth/auth-screen";
import { ONE_TIME_CODE_LENGTH, OneTimeCodeField } from "@/components/auth/plain-field";
import { TwoFactorSetupDetails } from "@/components/two-factor-setup-details";
import { useAuthSession } from "@/hooks/use-auth-session";
import { appHomeHref } from "@/lib/app-home";
import { authClient } from "@/lib/auth-client";
import {
  announceDocumentIdentity,
  clearAnonymousOnlyRoute,
  markAnonymousOnlyRoute,
  observeDocumentIdentity,
  replaceDocument,
} from "@/lib/document-identity";
import { setServerFieldError } from "@/lib/form-server-error";
import { pageHead } from "@/lib/page-title";
import { newPasswordSchema, PASSWORD_MIN_LENGTH } from "@/lib/password-policy";
import { ensureRouteQuery } from "@/lib/route-query";
import { resolveRouteSession } from "@/lib/route-session";
import { decideAnonymousOnlyRouteAccess } from "@/lib/route-session-access";
import { setSessionHint } from "@/lib/session-hint";
import { friendly, isCodeRejection } from "@/utils/friendly-error";
import { orpc } from "@/utils/orpc";
import { safeRedirectTo } from "@/utils/safe-redirect";

export const Route = createFileRoute("/$lang/_app/setup")({
  staticData: { pendingShape: "auth" },
  validateSearch: (search: Record<string, unknown>) => ({
    redirectTo: typeof search.redirectTo === "string" ? search.redirectTo : undefined,
  }),
  beforeLoad: async ({ context, params, search }) => {
    const [routeSession, cfg] = await Promise.all([
      resolveRouteSession(),
      ensureRouteQuery(context.queryClient, orpc.appConfig.queryKey(), () => orpc.appConfig.call()),
    ]);
    const decision = decideAnonymousOnlyRouteAccess(routeSession);
    if (decision.kind === "error") throw new Error("Route session unavailable");
    if (decision.kind === "redirect-authenticated") {
      throw redirect({ href: safeRedirectTo(search.redirectTo, params.lang) });
    }
    if (cfg.forceSso) {
      throw redirect({ to: "/$lang/login", params: { lang: params.lang }, search });
    }
  },
  head: ({ match }) => pageHead(match.context.i18n.t("nav:titles.setup")),
  component: SetupPage,
});

function errorCodeOf(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  return typeof error.code === "string" ? error.code : undefined;
}

type SetupStep = "account" | "totp-offer" | "totp-verify";

function SetupPage() {
  const { lang } = Route.useParams();
  const { redirectTo } = Route.useSearch();
  const [step, setStep] = useState<SetupStep>("account");
  // Set true as soon as Step 1 creates the admin and starts the local sign-in
  // handshake so a re-render during `signIn.email` neither re-marks this page
  // as anonymous-only nor unmounts the form if `appConfig` refetches early.
  const [signingIn, setSigningIn] = useState(false);
  // Kept only in React state across Step 1 → Step 2 so the optional TOTP
  // enrollment can call `authClient.twoFactor.enable({ password })` without
  // re-prompting; cleared as soon as enrollment starts, finishes, or is skipped.
  const [setupPassword, setSetupPassword] = useState("");
  const [totpURI, setTotpURI] = useState("");
  const [backupCodes, setBackupCodes] = useState<string[]>([]);

  if (step === "account" && !signingIn) {
    markAnonymousOnlyRoute();
  }

  const authSession = useAuthSession();
  const {
    data: configData,
    isPending: configPending,
    isLoadingError: configError,
    refetch: refetchConfig,
  } = useQuery(orpc.appConfig.queryOptions());
  const { t } = useTranslation(["auth", "common"]);

  const finishSetup = () => {
    setSetupPassword("");
    setTotpURI("");
    setBackupCodes([]);
    // full-reload:audited — Finish first-admin setup at APP_HOME with a fresh authenticated session.
    window.location.assign(redirectTo ? safeRedirectTo(redirectTo, lang) : appHomeHref(lang));
  };

  const sessionPending = step === "account" && !signingIn && authSession.state.status === "pending";
  const sessionError = step === "account" && !signingIn && authSession.state.status === "error";
  const forceSso = configData?.forceSso === true;
  const setupState = configData?.bootstrapSetupState ?? null;

  let body: ReactNode;
  if (step === "totp-offer" || step === "totp-verify") {
    body = (
      <OptionalTwoFactorStep
        step={step}
        password={setupPassword}
        totpURI={totpURI}
        backupCodes={backupCodes}
        onTotpStarted={(uri, codes) => {
          setSetupPassword("");
          setTotpURI(uri);
          setBackupCodes(codes);
          setStep("totp-verify");
        }}
        onDone={finishSetup}
      />
    );
  } else if (forceSso) {
    body = (
      <AuthCard
        title={t("auth:login.ssoRequiredTitle")}
        description={t("auth:login.ssoRequiredDescription")}
      >
        <Link
          to="/$lang/login"
          params={{ lang }}
          search={{ redirectTo }}
          className={cn(buttonVariants(), "min-h-[44px] w-full")}
        >
          {t("auth:login.signIn")}
        </Link>
      </AuthCard>
    );
  } else if (!signingIn && setupState === "expired") {
    body = (
      <AuthCard
        title={t("auth:bootstrapSetup.expiredTitle")}
        description={t("auth:bootstrapSetup.expiredDescription")}
      >
        <Button className="min-h-[44px] w-full" onClick={() => void refetchConfig()}>
          {t("auth:bootstrapSetup.checkAgain")}
        </Button>
        <Link
          to="/$lang/login"
          params={{ lang }}
          search={{ redirectTo }}
          className={cn(buttonVariants({ variant: "outline" }), "min-h-[44px] w-full")}
        >
          {t("auth:forgotPassword.backToLogin")}
        </Link>
      </AuthCard>
    );
  } else if (!signingIn && setupState !== "available") {
    body = (
      <AuthCard
        title={t("auth:bootstrapSetup.completeTitle")}
        description={t("auth:bootstrapSetup.completeDescription")}
      >
        <Link
          to="/$lang/login"
          params={{ lang }}
          search={{ redirectTo }}
          className={cn(buttonVariants(), "min-h-[44px] w-full")}
        >
          {t("auth:login.signIn")}
        </Link>
      </AuthCard>
    );
  } else {
    body = (
      <AuthCard
        title={t("auth:bootstrapSetup.title")}
        description={t("auth:bootstrapSetup.description")}
      >
        <div className="rounded-md border border-border bg-muted/40 p-3 text-sm">
          <div className="flex items-start gap-2.5">
            <Terminal className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            <div className="min-w-0 space-y-1">
              <p className="font-medium text-foreground">{t("auth:bootstrapSetup.logHintTitle")}</p>
              <p className="text-muted-foreground">{t("auth:bootstrapSetup.logHint")}</p>
            </div>
          </div>
        </div>
        <BootstrapAccountForm
          lang={lang}
          redirectTo={redirectTo}
          requiresAdminEmail={configData?.bootstrapRequiresAdminEmail === true}
          onSigningInChange={setSigningIn}
          onAccountReady={(password) => {
            setSigningIn(false);
            setSetupPassword(password);
            setStep("totp-offer");
          }}
        />
        <div className="text-center">
          <Link
            to="/$lang/login"
            params={{ lang }}
            search={{ redirectTo }}
            className={cn(buttonVariants({ variant: "link" }), "min-h-[44px]")}
          >
            {t("auth:login.signinHint")}
          </Link>
        </div>
      </AuthCard>
    );
  }

  return (
    <AuthConfigGate
      isPending={sessionPending || configPending}
      isError={sessionError || configError}
      onRetry={() => {
        if (sessionError) void authSession.actions.retry();
        void refetchConfig();
      }}
      fields={4}
    >
      {body}
    </AuthConfigGate>
  );
}

function BootstrapAccountForm({
  lang,
  redirectTo,
  requiresAdminEmail,
  onSigningInChange,
  onAccountReady,
}: {
  lang: string;
  redirectTo: string | undefined;
  requiresAdminEmail: boolean;
  onSigningInChange: (signingIn: boolean) => void;
  onAccountReady: (password: string) => void;
}) {
  const { t } = useTranslation(["auth", "validation"]);
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const tokenInput = useRef<HTMLInputElement>(null);
  const emailInput = useRef<HTMLInputElement>(null);

  const bootstrapAdmin = useMutation(
    orpc.setup.bootstrapFirstAdmin.mutationOptions({
      gcTime: 0,
      meta: { skipGlobalErrorToast: true },
    }),
  );

  const form = useForm({
    defaultValues: {
      token: "",
      name: "",
      email: "",
      password: "",
      confirmPassword: "",
    },
    onSubmit: async ({ value }) => {
      const email = value.email.trim();
      const password = value.password;
      try {
        await bootstrapAdmin.mutateAsync({
          token: value.token.trim(),
          name: value.name.trim(),
          email,
          password,
          locale: lang,
        });
      } catch (err) {
        console.error("[setup.bootstrapFirstAdmin]", err);
        const code = errorCodeOf(err);
        if (code === "BOOTSTRAP_TOKEN_INVALID") {
          setServerFieldError(form, "token", t("auth:bootstrapSetup.invalidToken"));
          tokenInput.current?.focus();
          return;
        }
        if (code === "BOOTSTRAP_EMAIL_NOT_ALLOWED") {
          setServerFieldError(form, "email", t("auth:bootstrapSetup.emailNotAllowed"));
          emailInput.current?.focus();
          return;
        }
        if (code === "BOOTSTRAP_EMAIL_TAKEN") {
          setServerFieldError(form, "email", t("auth:bootstrapSetup.emailTaken"));
          emailInput.current?.focus();
          return;
        }
        toast.error(friendly(err, t("auth:errors.couldNotCreateAccount")));
        return;
      } finally {
        // Drop cached mutation variables (plaintext token and password) immediately.
        bootstrapAdmin.reset();
      }

      form.reset();
      toast.success(t("auth:bootstrapSetup.createdSuccess"));

      // Clear the anonymous-only route marker BEFORE local sign-in so a peer
      // tab broadcast arriving during Step 2 cannot reload /setup and discard
      // optional TOTP enrollment. Defer `appConfig` invalidation until Step 2
      // (or login fallback) so the form never flashes "setup complete" while
      // `signIn.email` is in flight.
      onSigningInChange(true);
      clearAnonymousOnlyRoute();

      // Sign in immediately through Better-Auth so the optional TOTP step runs
      // against a real authenticated session with canonical cookies.
      let needsTwoFactor = false;
      try {
        const signIn = await authClient.signIn.email({ email, password });
        if (!signIn.error) {
          const data = signIn.data as Record<string, unknown> | null | undefined;
          if (data?.twoFactorRedirect) {
            needsTwoFactor = true;
          } else {
            const userId = signIn.data?.user?.id;
            if (typeof userId === "string" && userId.length > 0) {
              if (observeDocumentIdentity(userId)) {
                replaceDocument();
                return;
              }
              announceDocumentIdentity(userId);
              setSessionHint(queryClient, true);
              onAccountReady(password);
              void queryClient.invalidateQueries({ queryKey: orpc.appConfig.queryKey() });
              return;
            }
          }
        } else {
          console.error("[setup.autoSignIn]", signIn.error);
        }
      } catch (err) {
        console.error("[setup.autoSignIn]", err);
      }
      onSigningInChange(false);
      markAnonymousOnlyRoute();
      void queryClient.invalidateQueries({ queryKey: orpc.appConfig.queryKey() });
      navigate({
        to: "/$lang/login",
        params: { lang },
        search: needsTwoFactor ? { redirectTo, twoFactor: "true" } : { redirectTo },
      });
    },
    validators: {
      onSubmit: z
        .object({
          token: z.string().trim().min(1).max(256),
          name: z.string().trim().min(2).max(100),
          email: z.string().trim().max(254).pipe(z.email()),
          password: newPasswordSchema(),
          confirmPassword: z.string().min(1),
        })
        .refine((v) => v.password === v.confirmPassword, {
          message: t("validation:passwordsMustMatch"),
          path: ["confirmPassword"],
        }),
    },
  });

  return (
    <form
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        e.stopPropagation();
        form.handleSubmit();
      }}
      className="space-y-4"
    >
      <form.Field name="token">
        {(field) => (
          <TextField
            field={field}
            ref={tokenInput}
            label={t("auth:bootstrapSetup.tokenLabel")}
            description={t("auth:bootstrapSetup.tokenDescription")}
            inputMode="text"
            autoComplete="off"
            spellCheck={false}
          />
        )}
      </form.Field>

      <form.Field name="name">
        {(field) => (
          <TextField
            field={field}
            label={t("auth:fields.name")}
            inputMode="text"
            autoComplete="name"
          />
        )}
      </form.Field>

      <form.Field name="email">
        {(field) => (
          <TextField
            field={field}
            ref={emailInput}
            label={t("auth:fields.email")}
            description={
              requiresAdminEmail ? t("auth:bootstrapSetup.adminEmailRestriction") : undefined
            }
            type="email"
            autoComplete="email"
          />
        )}
      </form.Field>

      <form.Field name="password">
        {(field) => (
          <TextField
            field={field}
            label={t("auth:fields.password")}
            description={t("auth:fields.passwordRule", { min: PASSWORD_MIN_LENGTH })}
            type="password"
            autoComplete="new-password"
          />
        )}
      </form.Field>

      <form.Field name="confirmPassword">
        {(field) => (
          <TextField
            field={field}
            label={t("auth:bootstrapSetup.confirmPasswordLabel")}
            type="password"
            autoComplete="new-password"
          />
        )}
      </form.Field>

      <form.Subscribe
        selector={(state) => ({ canSubmit: state.canSubmit, isSubmitting: state.isSubmitting })}
      >
        {({ canSubmit, isSubmitting }) => (
          <Button
            type="submit"
            className="min-h-[44px] w-full"
            disabled={!canSubmit || isSubmitting}
          >
            {isSubmitting ? t("auth:bootstrapSetup.submitting") : t("auth:bootstrapSetup.submit")}
          </Button>
        )}
      </form.Subscribe>
    </form>
  );
}

function OptionalTwoFactorStep({
  step,
  password,
  totpURI,
  backupCodes,
  onTotpStarted,
  onDone,
}: {
  step: "totp-offer" | "totp-verify";
  password: string;
  totpURI: string;
  backupCodes: string[];
  onTotpStarted: (totpURI: string, backupCodes: string[]) => void;
  onDone: () => void;
}) {
  const { t } = useTranslation(["auth"]);
  const [verifyCode, setVerifyCode] = useState("");
  const [codeError, setCodeError] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const codeInput = useRef<HTMLInputElement>(null);

  const handleStartTotp = async () => {
    if (isLoading) return;
    setIsLoading(true);
    try {
      const result = await authClient.twoFactor.enable({
        password,
        method: "totp",
      });
      if (result.error || result.data?.method !== "totp") {
        console.error("[setup.twoFactor.enable]", result.error);
        toast.error(t("auth:twoFactor.couldNotStartSetup"));
        return;
      }
      onTotpStarted(result.data.totpURI || "", result.data.backupCodes || []);
    } catch (err) {
      console.error("[setup.twoFactor.enable]", err);
      toast.error(t("auth:twoFactor.couldNotStartSetup"));
    } finally {
      setIsLoading(false);
    }
  };

  const handleVerify = async () => {
    if (isLoading) return;
    setIsLoading(true);
    setCodeError(null);
    try {
      const result = await authClient.twoFactor.verifyTotp({ code: verifyCode });
      if (result.error) {
        console.error("[setup.twoFactor.verifyTotp]", result.error);
        if (isCodeRejection(result.error)) {
          setCodeError(t("auth:errors.invalidTotp"));
          codeInput.current?.focus();
          codeInput.current?.select();
        } else {
          toast.error(friendly(result.error));
        }
        return;
      }
      toast.success(t("auth:twoFactor.enabledSuccess"));
      onDone();
    } catch (err) {
      console.error("[setup.twoFactor.verifyTotp]", err);
      toast.error(friendly(err));
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <AuthCard
      title={t("auth:bootstrapSetup.totpTitle")}
      description={t("auth:bootstrapSetup.totpDescription")}
    >
      {step === "totp-offer" ? (
        <>
          <p className="text-sm text-muted-foreground">{t("auth:bootstrapSetup.totpGraceNote")}</p>
          <Button className="min-h-[44px] w-full" onClick={handleStartTotp} disabled={isLoading}>
            {isLoading ? t("auth:twoFactor.settingUp") : t("auth:bootstrapSetup.totpStart")}
          </Button>
          <Button
            variant="outline"
            className="min-h-[44px] w-full"
            onClick={onDone}
            disabled={isLoading}
          >
            {t("auth:bootstrapSetup.totpSkip")}
          </Button>
        </>
      ) : (
        <>
          <TwoFactorSetupDetails
            backupCodes={backupCodes}
            backupCodesLabel={t("auth:twoFactor.backupCodesLabel")}
            manualPrompt={t("auth:twoFactor.addKeyToApp")}
            qrPrompt={t("auth:twoFactor.scanQrPrompt")}
            totpURI={totpURI}
          />
          <OneTimeCodeField
            id="setup-verify-code"
            label={t("auth:fields.verificationCode")}
            value={verifyCode}
            error={codeError}
            inputRef={codeInput}
            onValueChange={(value) => {
              setVerifyCode(value);
              setCodeError(null);
            }}
            onComplete={handleVerify}
          />
          <Button
            className="min-h-[44px] w-full"
            onClick={handleVerify}
            disabled={verifyCode.length !== ONE_TIME_CODE_LENGTH || isLoading}
          >
            {isLoading ? t("auth:twoFactor.verifying") : t("auth:bootstrapSetup.totpFinish")}
          </Button>
          <Button
            variant="ghost"
            className="min-h-[44px] w-full"
            onClick={onDone}
            disabled={isLoading}
          >
            {t("auth:bootstrapSetup.totpSkip")}
          </Button>
        </>
      )}
    </AuthCard>
  );
}
