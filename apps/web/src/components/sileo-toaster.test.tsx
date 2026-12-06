import enCommon from "@knowledge-base/locales/src/en-US/common.json";
import enSettings from "@knowledge-base/locales/src/en-US/settings.json";
import esCommon from "@knowledge-base/locales/src/es-MX/common.json";
import esSettings from "@knowledge-base/locales/src/es-MX/settings.json";
import { Toaster, toast, toastQueue } from "@knowledge-base/ui/components/sileo";
import LazySileoToaster from "@knowledge-base/ui/components/sileo-toaster";
import { createInstance } from "i18next";
import type { EffectCallback, MouseEvent, ReactElement, ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { sileo } from "sileo";
import { afterEach, describe, expect, it, vi } from "vitest";
import { UiLabelsBridge } from "./ui-labels-bridge";

const hookHarness = vi.hoisted(() => ({
  runEffects: false,
  pinOwnerId: null as number | null,
  cleanups: [] as Array<() => void>,
  subscriptions: [] as Array<() => void>,
}));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const origEffect = actual.useEffect;
  const origLayoutEffect = actual.useLayoutEffect;
  const origSyncStore = actual.useSyncExternalStore;
  const origState = actual.useState;
  const runEffect = (effect: EffectCallback) => {
    const cleanup = effect();
    if (typeof cleanup === "function") hookHarness.cleanups.push(cleanup);
  };
  return {
    ...actual,
    useState: <T,>(initial: T | (() => T)) => {
      if (hookHarness.runEffects && hookHarness.pinOwnerId !== null) {
        return [hookHarness.pinOwnerId as unknown as T, () => {}] as const;
      }
      return origState(initial);
    },
    useEffect: (effect: EffectCallback, deps?: readonly unknown[]) => {
      if (hookHarness.runEffects) {
        runEffect(effect);
        return;
      }
      origEffect(effect, deps);
    },
    useLayoutEffect: (effect: EffectCallback, deps?: readonly unknown[]) => {
      if (hookHarness.runEffects) {
        runEffect(effect);
        return;
      }
      origLayoutEffect(effect, deps);
    },
    useSyncExternalStore: <T,>(
      subscribe: (onStoreChange: () => void) => () => void,
      getSnapshot: () => T,
      getServerSnapshot?: () => T,
    ): T => {
      if (hookHarness.runEffects) {
        hookHarness.subscriptions.push(subscribe(() => {}));
        return getSnapshot();
      }
      return origSyncStore(subscribe, getSnapshot, getServerSnapshot);
    },
  };
});

const fakeWindow = {
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  addEventListener() {},
  removeEventListener() {},
};

function resetHarness() {
  for (const unsub of hookHarness.subscriptions.splice(0)) unsub();
  for (const cleanup of hookHarness.cleanups.splice(0)) cleanup();
  hookHarness.runEffects = false;
  hookHarness.pinOwnerId = null;
}

afterEach(() => {
  resetHarness();
  toast.clear();
  vi.unstubAllGlobals();
});

async function makeI18n(language: "en-US" | "es-MX") {
  const i18n = createInstance();
  await i18n.init({
    lng: language,
    resources: { "en-US": { common: enCommon }, "es-MX": { common: esCommon } },
    defaultNS: "common",
    interpolation: { escapeValue: false },
    react: { useSuspense: false },
  });
  return i18n;
}

type ToasterClickElement = ReactElement<{ onClick?: (event: Partial<MouseEvent>) => void }>;

function LazyToasterCapture({ sink }: { sink: { element?: ToasterClickElement } }) {
  sink.element = LazySileoToaster({});
  return null;
}

describe("Toaster eager live regions", () => {
  it("renders always-mounted polite and assertive live regions without eagerly rendering sileo", () => {
    const markup = renderToStaticMarkup(<Toaster />);
    expect(markup).toContain(
      'role="status" aria-live="polite" aria-atomic="false" aria-relevant="additions" class="sr-only" data-toast-live="polite"',
    );
    expect(markup).toContain(
      'role="alert" aria-live="assertive" aria-atomic="false" aria-relevant="additions" class="sr-only" data-toast-live="assertive"',
    );
    expect(markup).not.toContain("data-sileo-viewport");
  });

  it("announces bursts, identical repeats, dismiss, clear, pre-mount replay, and single-owner suppression", async () => {
    vi.stubGlobal("window", fakeWindow);
    // Pre-mount toast buffered until live region subscribes.
    toast.error("Pre-mount failure");

    hookHarness.runEffects = true;
    hookHarness.pinOwnerId = 101;
    renderToStaticMarkup(<Toaster />);
    // Flush microtask scheduled for pre-mount announcements.
    await Promise.resolve();

    const firstId = toast.success("Saved");
    toast.success("Saved"); // identical repeat must stay distinct
    toast.error("Sync failed", { action: { label: "Retry", onClick: () => {} } });

    const markup = renderToStaticMarkup(<Toaster />);
    const politeRegion =
      markup.match(/data-toast-live="polite">([\s\S]*?)<\/div><div role="alert"/)?.[1] ?? "";
    const assertiveRegion =
      markup.match(/data-toast-live="assertive">([\s\S]*?)<\/div>$/)?.[1] ?? "";
    expect(politeRegion.match(/<p>Saved<\/p>/g)).toHaveLength(2);
    expect(assertiveRegion).toContain("<p>Pre-mount failure</p>");
    expect(assertiveRegion).toContain("<p>Sync failed — Retry</p>");

    // A second mounted Toaster does not duplicate live announcements.
    hookHarness.pinOwnerId = 102;
    const secondary = renderToStaticMarkup(<Toaster />);
    expect(secondary).toContain('data-toast-live="polite"></div>');
    expect(secondary).toContain('data-toast-live="assertive"></div>');

    hookHarness.pinOwnerId = 101;
    toast.dismiss(firstId);
    const afterDismiss = renderToStaticMarkup(<Toaster />);
    const politeAfterDismiss =
      afterDismiss.match(/data-toast-live="polite">([\s\S]*?)<\/div><div role="alert"/)?.[1] ?? "";
    expect(politeAfterDismiss.match(/<p>Saved<\/p>/g)).toHaveLength(1);

    toast.clear();
    const afterClear = renderToStaticMarkup(<Toaster />);
    expect(afterClear).toContain('data-toast-live="polite"></div>');
    expect(afterClear).toContain('data-toast-live="assertive"></div>');
  });
});

describe("LazySileoToaster action toasts and localized titles", () => {
  it("applies translated Spanish and English status titles and Label in Name on promoted toasts", async () => {
    const captured: Array<{ title?: string; description?: unknown; autopilot?: unknown }> = [];
    const fakeBackend = {
      ...sileo,
      show: vi.fn((opts) => {
        captured.push(opts);
        return opts.id ?? "1";
      }),
      success: vi.fn((opts) => {
        captured.push(opts);
        return opts.id ?? "1";
      }),
      error: vi.fn((opts) => {
        captured.push(opts);
        return opts.id ?? "1";
      }),
      info: vi.fn((opts) => {
        captured.push(opts);
        return opts.id ?? "1";
      }),
      warning: vi.fn((opts) => {
        captured.push(opts);
        return opts.id ?? "1";
      }),
      dismiss: vi.fn(),
      clear: vi.fn(),
    };
    toastQueue.attach(fakeBackend);
    vi.stubGlobal("window", fakeWindow);

    for (const [lang, common, settings, actionLabel] of [
      ["es-MX", esCommon, esSettings, "Deshacer"],
      ["en-US", enCommon, enSettings, "Undo"],
    ] as const) {
      resetHarness();
      const i18n = await makeI18n(lang);
      // Enable effect execution so ToastLabelsSync applies the bridge's locale.
      hookHarness.runEffects = true;
      renderToStaticMarkup(
        <I18nextProvider i18n={i18n}>
          <UiLabelsBridge>
            <Toaster />
          </UiLabelsBridge>
        </I18nextProvider>,
      );
      // Re-attach fakeBackend in case LazySileoToaster's effect attached real sileo.
      toastQueue.attach(fakeBackend);

      captured.length = 0;
      const longSuccess = `${settings.credentials.revokeSuccess} — ${"detalle extendido ".repeat(8)}`;
      const longWarning = `${settings.credentials.revokeError} — ${"advertencia extendida ".repeat(8)}`;
      const longInfo = `${settings.credentials.revokeSuccess} — ${"información extendida ".repeat(8)}`;
      const longNotice = `${settings.credentials.revokeSuccess} — ${"aviso extendido ".repeat(8)}`;
      toast.success(longSuccess, { action: { label: actionLabel, onClick: vi.fn() } });
      toast.warning(longWarning);
      toast.info(longInfo);
      toast.message(longNotice);

      expect(captured.map((entry) => entry.title)).toEqual([
        common.toast.success,
        common.toast.warning,
        common.toast.info,
        common.toast.message,
      ]);
      expect(captured[0]?.autopilot).toEqual({ expand: 0, collapse: 0 });
      // Verify ToastAction carries the localized status title in its accessible name
      // (WCAG 2.5.3 Label in Name) and renders as a non-nested span.
      const descElement = captured[0]?.description as ReactElement<{ children?: ReactNode[] }>;
      const actionChild = Array.isArray(descElement?.props?.children)
        ? (descElement.props.children[1] as ReactElement<{ accessibleLabel?: string }>)
        : undefined;
      expect(actionChild?.props?.accessibleLabel).toBe(
        `${common.toast.success}: ${longSuccess} — ${actionLabel}`,
      );
      hookHarness.runEffects = false;
      const descMarkup = renderToStaticMarkup(<div>{captured[0]?.description as ReactNode}</div>);
      expect(descMarkup).toContain("data-toast-body=");
      expect(descMarkup).toContain("data-toast-action-id=");
      expect(descMarkup).toContain("data-sileo-button=");
      expect(descMarkup).not.toMatch(/<(a|button)\b/);

      // Verify real sileo SSR markup contains no nested interactive elements.
      toastQueue.attach(sileo);
      toast.success(settings.credentials.revokeSuccess, {
        action: { label: actionLabel, onClick: vi.fn() },
      });
      const toasterMarkup = renderToStaticMarkup(<LazySileoToaster />);
      const buttons =
        toasterMarkup.match(/<button[^>]*data-sileo-toast[^>]*>[\s\S]*?<\/button>/g) ?? [];
      expect(buttons.length).toBeGreaterThan(0);
      for (const button of buttons) {
        expect(button.slice(button.indexOf(">") + 1, -"</button>".length)).not.toMatch(
          /<(a|button)\b/,
        );
      }
      toast.clear();
      toastQueue.attach(fakeBackend);
    }

    toastQueue.attach(sileo);
  });

  it("delegates wrapper clicks to the action handler and ignores exiting toasts", () => {
    toastQueue.attach(sileo);
    vi.stubGlobal("window", fakeWindow);
    const onUndo = vi.fn();
    toast.success("Archived", { action: { label: "Undo", onClick: onUndo } });
    const markup = renderToStaticMarkup(<LazySileoToaster />);
    const match = markup.match(/data-toast-action-id="([^"]+)"/);
    expect(match).toBeTruthy();

    const sink: { element?: ToasterClickElement } = {};
    renderToStaticMarkup(<LazyToasterCapture sink={sink} />);
    const onClick = sink.element?.props.onClick;
    expect(onClick).toBeTypeOf("function");

    const stopPropagation = vi.fn();
    const preventDefault = vi.fn();
    const exitingToast = {
      getAttribute: (name: string) => (name === "data-exiting" ? "true" : null),
      querySelector: () => ({ getAttribute: () => match?.[1] ?? null }),
    };
    onClick?.({
      target: { closest: () => exitingToast } as unknown as EventTarget,
      preventDefault,
      stopPropagation,
    });
    expect(onUndo).not.toHaveBeenCalled();

    const activeToast = {
      getAttribute: () => null,
      querySelector: () => ({ getAttribute: () => match?.[1] ?? null }),
    };
    onClick?.({
      target: { closest: () => activeToast } as unknown as EventTarget,
      preventDefault,
      stopPropagation,
    });
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(stopPropagation).toHaveBeenCalledOnce();
    expect(onUndo).toHaveBeenCalledOnce();
  });
});
