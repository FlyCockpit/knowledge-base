import {
  getCurrentDBAdapterAsyncLocalStorage,
  queueAfterTransactionHook,
} from "@better-auth/core/context";
import { type LogSite, logEvent, logInternalError } from "@knowledge-base/env/log";

export const VERIFICATION_MAIL_LOG_SITE = "auth.verification-email";
export const VERIFICATION_MAIL_SKIPPED_LOG_SITE = "auth.verification-email-skipped";

/**
 * Detached sends in flight at once, process-wide. Each is bounded by the
 * mailer's own timeouts and retries; during an SMTP outage sign-ups past this
 * get no mail now (logged) and keep their account: sign-in and the
 * verify-email page send it again.
 */
export const MAX_DETACHED_VERIFICATION_MAILS = 64;

const detached = new Set<Promise<void>>();

async function inTransaction(): Promise<boolean> {
  try {
    const storage = await getCurrentDBAdapterAsyncLocalStorage();
    return storage.getStore()?.isTransactionActive === true;
  } catch {
    return false;
  }
}

function startDetached(send: () => Promise<void>, logSite: LogSite): void {
  if (detached.size >= MAX_DETACHED_VERIFICATION_MAILS) {
    logEvent(VERIFICATION_MAIL_SKIPPED_LOG_SITE, { count: detached.size });
    return;
  }
  const task: Promise<void> = send()
    .catch((error: unknown) => logInternalError(logSite, error))
    .finally(() => detached.delete(task));
  detached.add(task);
}

/**
 * Shutdown: wait at most `timeoutMs` for the detached sends in flight,
 * including ones started while waiting (requests the HTTP drain still answers),
 * so a deploy does not cut a mail being delivered. Resolves with how many were
 * still running at the bound.
 */
export async function drainVerificationMail(timeoutMs: number): Promise<number> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let expired = false;
  const bound = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      expired = true;
      resolve();
    }, timeoutMs);
  });
  while (detached.size > 0 && !expired) {
    await Promise.race([Promise.allSettled([...detached]), bound]);
  }
  clearTimeout(timer);
  return detached.size;
}

/**
 * Deliver an auth mail (verification, password reset) off the HTTP request
 * path.
 *
 * Every caller awaits this, but it never awaits SMTP: inside an open auth
 * transaction the send is queued for after the commit and detached from the
 * request; outside one (Better Auth 1.7.29+ already runs sign-up's callback
 * from its own after-transaction hook, and `/request-password-reset` mints its
 * token outside any transaction) the send starts detached right away. Either
 * way the response goes out while SMTP is still working, so its timing and
 * status cannot reveal whether the address exists or whether the mail went
 * out.
 *
 * A rollback queues nothing; a detached failure is logged by class only —
 * under `logSite`, never with the token, address or SMTP message — and never
 * fails the request that triggered it. Verification mail is re-sent on the
 * next sign-in or from the verify-email page; a reset link is requested again.
 *
 * At most `MAX_DETACHED_VERIFICATION_MAILS` are in flight at once; during an
 * SMTP outage the rest are skipped (logged) and get their mail on the next
 * attempt.
 *
 * Not the durable job outbox: the links are JWTs signed with the server-only
 * BETTER_AUTH_SECRET, which the worker does not hold, and storing a signed
 * link in Postgres would put a live credential in every backup.
 */
export async function queueAfterCommitDetached(
  send: () => Promise<void>,
  opts?: { logSite?: LogSite },
): Promise<void> {
  const logSite = opts?.logSite ?? VERIFICATION_MAIL_LOG_SITE;
  if (await inTransaction()) {
    await queueAfterTransactionHook(async () => startDetached(send, logSite));
    return;
  }
  startDetached(send, logSite);
}
