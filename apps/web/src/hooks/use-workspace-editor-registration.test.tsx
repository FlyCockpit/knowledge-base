import { act, useLayoutEffect } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { useKbWorkspaceStore } from "@/stores/kb-workspace";

import { useWorkspaceEditorRegistration } from "./use-workspace-editor-registration";

/**
 * The registered save/discard/keepDraft must invoke the latest render's
 * closures. The hook reads them through a ref refreshed in a layout effect,
 * which runs before paint — so a workspace call between two commits (⌘S,
 * "close tab") still reaches the newest closures. A ref refreshed in a
 * passive effect would lag one commit and could save stale content on close;
 * the same-commit probe below fails exactly that regression.
 */

type Editor = {
  dirty: boolean;
  canSave: boolean;
  canEdit: boolean;
  pending: boolean;
  uploading: boolean;
  save: () => Promise<boolean>;
  discard: () => void;
  keepDraft: () => boolean;
};

const base = {
  dirty: false,
  canSave: true,
  canEdit: true,
  pending: false,
  uploading: false,
  save: async () => true,
  discard: () => {},
  keepDraft: () => false,
};

function Doc({ editor }: { editor: Editor }) {
  useWorkspaceEditorRegistration({
    kbId: "kb1",
    owner: "user:1",
    tab: { path: "notes" },
    ...editor,
  });
  return null;
}

/**
 * Mounted beside Doc for the whole test, inert until `armed`. When a commit
 * arms it, its layout effect — which runs after Doc's layout effects, Doc
 * being the earlier sibling — calls the registered save inside that same
 * commit, before any passive effect could run.
 */
function Probe({ armed }: { armed: boolean }) {
  useLayoutEffect(() => {
    if (armed) void useKbWorkspaceStore.getState().editor?.save();
  });
  return null;
}

/** The small in-memory DOM the repo's no-DOM-lib tests render into. */
function stubDom() {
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
  const win = {
    document: doc,
    HTMLIFrameElement: class {},
    addEventListener() {},
    removeEventListener() {},
  };
  vi.stubGlobal("window", win);
  vi.stubGlobal("document", doc);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  return container;
}

describe("useWorkspaceEditorRegistration registered actions", () => {
  afterEach(() => {
    useKbWorkspaceStore.setState({ editor: null });
    vi.unstubAllGlobals();
  });

  it("calls the latest render's save and discard, not a previous commit's", async () => {
    const container = stubDom();
    const root = createRoot(container as unknown as Element);
    const savesA = vi.fn(async () => true);
    const savesB = vi.fn(async () => true);
    const savesC = vi.fn(async () => true);
    const savesD = vi.fn(async () => true);
    const discardsA = vi.fn();
    const discardsB = vi.fn();
    const show = (editor: Editor, armed = false) =>
      root.render(
        <>
          <Doc editor={editor} />
          <Probe armed={armed} />
        </>,
      );
    try {
      // v1 then v2 in one act scope: a keystroke landed, a pending save
      // settled — the committed closures differ from the first render's.
      await act(async () => {
        show({ ...base, save: savesA, discard: discardsA });
        show({ ...base, save: savesB, discard: discardsB });
      });
      // The workspace calls the registered editor after both commits.
      const registered = useKbWorkspaceStore.getState().editor;
      expect(registered?.key).toBe(JSON.stringify(["notes", null, null, null]));
      await act(async () => {
        await registered?.save();
      });
      await act(async () => {
        registered?.discard();
      });
      expect(savesB).toHaveBeenCalledTimes(1);
      expect(savesA).not.toHaveBeenCalled();
      expect(discardsB).toHaveBeenCalledTimes(1);
      expect(discardsA).not.toHaveBeenCalled();

      // A commit with no act flush after it: the workspace reaches the editor
      // between commits, so the registered save must already be the new
      // render's closure (not one captured when the editor first registered).
      flushSync(() => {
        show({ ...base, save: savesC });
      });
      const saving = useKbWorkspaceStore.getState().editor?.save();
      expect(savesC).toHaveBeenCalledTimes(1);
      expect(savesB).toHaveBeenCalledTimes(1);
      await act(async () => {
        await saving;
      });

      // Same commit, no passive flush in between: the probe's layout effect
      // runs after the hook's own layout effect within the v4 commit, before
      // paint — the window a passive-effect ref would get wrong.
      flushSync(() => {
        show({ ...base, save: savesD }, true);
      });
      expect(savesD).toHaveBeenCalledTimes(1);
      expect(savesC).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });
});
