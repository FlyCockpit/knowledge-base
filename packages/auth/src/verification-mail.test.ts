import { runWithTransaction } from "@better-auth/core/context";
import { captureLog } from "@knowledge-base/env/log";
import { describe, expect, it, vi } from "vitest";
import {
  drainVerificationMail,
  MAX_DETACHED_VERIFICATION_MAILS,
  queueAfterCommitDetached,
  VERIFICATION_MAIL_LOG_SITE,
  VERIFICATION_MAIL_SKIPPED_LOG_SITE,
} from "./verification-mail";

type FakeAdapter = Parameters<typeof runWithTransaction>[0];

const RESET_EMAIL_LOG_SITE = "auth.reset-email";

function fakeAdapter(events: string[]): FakeAdapter {
  const adapter = {
    options: { adapterConfig: { transaction: true } },
    transaction: async <R>(fn: (trx: unknown) => Promise<R>) => {
      events.push("begin");
      try {
        const result = await fn(adapter);
        events.push("commit");
        return result;
      } catch (error) {
        events.push("rollback");
        throw error;
      }
    },
  };
  return adapter as unknown as FakeAdapter;
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe("queueAfterCommitDetached", () => {
  it("starts the send detached outside a transaction and resolves while it hangs", async () => {
    let finish: () => void = () => {};
    const hanging = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    await queueAfterCommitDetached(hanging);
    expect(hanging).toHaveBeenCalledOnce();
    // The detached task is still running after the caller's await resolved.
    expect(await drainVerificationMail(20)).toBe(1);
    const drained = drainVerificationMail(5_000);
    finish();
    expect(await drained).toBe(0);
  });

  it("drains verification and reset sends alike, whatever their log site", async () => {
    const done: string[] = [];
    const verification = queueAfterCommitDetached(async () => {
      await tick();
      done.push("verification");
    });
    const reset = queueAfterCommitDetached(
      async () => {
        await tick();
        done.push("reset");
      },
      { logSite: RESET_EMAIL_LOG_SITE },
    );
    await verification;
    await reset;
    expect(await drainVerificationMail(5_000)).toBe(0);
    expect(done.sort()).toEqual(["reset", "verification"]);
  });

  it("still waits for commit and drops the send on rollback inside a transaction", async () => {
    const events: string[] = [];
    const send = vi.fn(async () => {
      events.push("send");
    });
    await expect(
      runWithTransaction(fakeAdapter(events), async () => {
        await queueAfterCommitDetached(send);
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");
    expect(events).toEqual(["begin", "rollback"]);
    expect(send).not.toHaveBeenCalled();
  });

  it("sends only after the commit and does not hold the transaction for it", async () => {
    const events: string[] = [];
    let finish: () => void = () => {};
    const send = vi.fn(() => {
      events.push("send");
      return new Promise<void>((resolve) => {
        finish = resolve;
      });
    });
    await runWithTransaction(fakeAdapter(events), async () => {
      await queueAfterCommitDetached(send);
      events.push("insert done");
    });
    // The transaction returned although the send has not settled.
    expect(events).toEqual(["begin", "insert done", "commit", "send"]);
    finish();
  });

  it("sends nothing when the transaction rolls back", async () => {
    const events: string[] = [];
    const send = vi.fn(async () => {});
    await expect(
      runWithTransaction(fakeAdapter(events), async () => {
        await queueAfterCommitDetached(send);
        throw new Error("unique violation");
      }),
    ).rejects.toThrow("unique violation");
    expect(events).toEqual(["begin", "rollback"]);
    expect(send).not.toHaveBeenCalled();
  });

  it("never rejects: a failing send is logged by class only", async () => {
    const log = captureLog();
    try {
      await queueAfterCommitDetached(async () => {
        throw new Error("535 auth failed for secret-user");
      });
      await vi.waitFor(() =>
        expect(log.records.some((r) => r.site === VERIFICATION_MAIL_LOG_SITE)).toBe(true),
      );
      expect(JSON.stringify(log.records)).not.toContain("secret-user");
    } finally {
      log.restore();
    }
  });

  it("logs a reset-mail failure under the caller's log site, still class only", async () => {
    const log = captureLog();
    try {
      await queueAfterCommitDetached(
        async () => {
          throw new Error("connect ETIMEDOUT for secret-recipient");
        },
        { logSite: RESET_EMAIL_LOG_SITE },
      );
      await vi.waitFor(() =>
        expect(log.records.some((r) => r.site === RESET_EMAIL_LOG_SITE)).toBe(true),
      );
      expect(log.records.some((r) => r.site === VERIFICATION_MAIL_LOG_SITE)).toBe(false);
      expect(JSON.stringify(log.records)).not.toContain("secret-recipient");
      expect(JSON.stringify(log.records)).not.toContain("ETIMEDOUT");
    } finally {
      log.restore();
    }
  });

  it("bounds the detached sends in flight and logs the ones it skips", async () => {
    const releases: Array<() => void> = [];
    const hanging = () =>
      new Promise<void>((resolve) => {
        releases.push(resolve);
      });
    const log = captureLog();
    try {
      for (let i = 0; i < MAX_DETACHED_VERIFICATION_MAILS; i++) {
        await runWithTransaction(fakeAdapter([]), () => queueAfterCommitDetached(hanging));
      }
      const extra = vi.fn(async () => {});
      await runWithTransaction(fakeAdapter([]), () => queueAfterCommitDetached(extra));
      expect(extra).not.toHaveBeenCalled();
      expect(log.records).toContainEqual(
        expect.objectContaining({ site: VERIFICATION_MAIL_SKIPPED_LOG_SITE, level: "warn" }),
      );
      // Shutdown waits only up to its bound and reports what is still running.
      expect(await drainVerificationMail(20)).toBe(MAX_DETACHED_VERIFICATION_MAILS);
      const drained = drainVerificationMail(5_000);
      for (const release of releases) release();
      expect(await drained).toBe(0);
      // Capacity is back once they settle.
      const next = vi.fn(async () => {});
      await runWithTransaction(fakeAdapter([]), () => queueAfterCommitDetached(next));
      expect(next).toHaveBeenCalledOnce();
    } finally {
      log.restore();
    }
  });
});
