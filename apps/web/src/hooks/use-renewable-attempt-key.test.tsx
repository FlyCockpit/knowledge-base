import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useRenewableAttemptKey } from "./use-renewable-attempt-key";

/**
 * Mounted like the hook's real callers (members-panel, mirror-panel): the
 * component's renders read the key into the fixture, and the event path —
 * the test body, in `act` — calls `renew()`, as a submit handler would.
 */
function Harness({ fixture }: { fixture: { key: string; renew: () => string } }) {
  const attempt = useRenewableAttemptKey();
  fixture.key = attempt.key;
  fixture.renew = attempt.renew;
  return null;
}

it("keeps a compact key across rerenders until explicitly renewed", async () => {
  const doc = {
    nodeType: 9,
    addEventListener() {},
    removeEventListener() {},
    activeElement: null,
  };
  const container = {
    nodeType: 1,
    nodeName: "DIV",
    tagName: "DIV",
    ownerDocument: doc,
    addEventListener() {},
    removeEventListener() {},
    textContent: "",
  };
  vi.stubGlobal("window", {
    document: doc,
    HTMLIFrameElement: class {},
    addEventListener() {},
    removeEventListener() {},
  });
  vi.stubGlobal("document", doc);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(container as unknown as Element);
  const fixture = { key: "", renew: () => "" };
  try {
    await act(async () => {
      root.render(<Harness fixture={fixture} />);
    });
    const first = fixture.key;
    expect(first).toMatch(/^[0-9a-f]{32}$/);

    // A rerender (an identical retry) keeps the key.
    await act(async () => {
      root.render(<Harness fixture={fixture} />);
    });
    expect(fixture.key).toBe(first);

    // Renewing from the event path replaces it: the next render carries the new key.
    let renewed = "";
    await act(async () => {
      renewed = fixture.renew();
    });
    expect(renewed).toMatch(/^[0-9a-f]{32}$/);
    expect(fixture.key).toBe(renewed);
    expect(fixture.key).not.toBe(first);
  } finally {
    await act(async () => {
      root.unmount();
    });
    vi.unstubAllGlobals();
  }
});
