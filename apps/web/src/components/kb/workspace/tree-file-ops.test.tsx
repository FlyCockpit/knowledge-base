import enKb from "@knowledge-base/locales/src/en-US/kb.json";
import { createInstance } from "i18next";
import { act, isValidElement, type KeyboardEvent, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { WorkspaceTab } from "@/lib/kb-workspace/tabs";
import type { TreeNode } from "@/lib/kb-workspace/tree";
import type { WorkspaceFileRequest } from "@/stores/kb-workspace";

const toast = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock("@knowledge-base/ui/components/sileo", () => ({ toast }));

import { startNewDraft, useTreeFileOps } from "./tree-file-ops";

const i18n = createInstance();
beforeAll(async () => {
  await i18n.init({
    lng: "en-US",
    fallbackLng: "en-US",
    ns: ["kb"],
    defaultNS: "kb",
    resources: { "en-US": { kb: enKb } },
    interpolation: { escapeValue: false },
    react: { useSuspense: false },
  });
});
beforeEach(() => toast.error.mockReset());

type Ops = ReturnType<typeof useTreeFileOps>;
const paths = ["guides/alpha.md", "guides/beta.md", "readme.md"];
const file = (path: string): TreeNode => ({
  kind: "file",
  path,
  name: path.slice(path.lastIndexOf("/") + 1),
});
const key = (k: string, shiftKey = false) => {
  const preventDefault = vi.fn();
  const event = {
    key: k,
    shiftKey,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    preventDefault,
  } as unknown as KeyboardEvent<HTMLDivElement>;
  return { event, preventDefault };
};

type Started = [WorkspaceTab, WorkspaceFileRequest][];

/** Renders nothing; its render only reads the hook's result into the fixture. */
function Harness({ canWrite, fixture }: { canWrite: boolean; fixture: Fixture }) {
  fixture.ops = useTreeFileOps({
    canWrite,
    paths,
    start: (tab, request) => fixture.started.push([tab, request]),
    newBusy: () => false,
  });
  return null;
}

type Fixture = { ops: Ops | null; started: Started };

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

/**
 * Mounts the workspace tree's file operations once and hands its result to the
 * test: reading `ops()` and calling it (rename, move, row keys) is the tree's
 * event path, outside render.
 */
async function mountOps(options: { canWrite: boolean }) {
  const container = stubDom();
  const root = createRoot(container as unknown as Element);
  const fixture: Fixture = { ops: null, started: [] };
  const unmount = async () => {
    await act(async () => {
      root.unmount();
    });
    vi.unstubAllGlobals();
  };
  try {
    await act(async () => {
      root.render(
        <I18nextProvider i18n={i18n}>
          <Harness canWrite={options.canWrite} fixture={fixture} />
        </I18nextProvider>,
      );
    });
  } catch (error) {
    await unmount();
    throw error;
  }
  return { ops: () => fixture.ops, started: fixture.started, unmount };
}

/** Every `aria-label` an element tree carries (the toolbar's buttons). */
function ariaLabels(node: ReactNode): string[] {
  if (!isValidElement<{ children?: ReactNode; "aria-label"?: unknown }>(node)) return [];
  const own = typeof node.props["aria-label"] === "string" ? [node.props["aria-label"]] : [];
  const { children } = node.props;
  return own.concat(...(Array.isArray(children) ? children : [children]).map(ariaLabels));
}

describe("tree file operations", () => {
  it("offers nothing to a viewer who can't write", async () => {
    const mounted = await mountOps({ canWrite: false });
    try {
      expect(mounted.ops()?.treeProps).toEqual({});
      expect(mounted.ops()?.dialogs).toBeNull();
      expect(mounted.started).toEqual([]);
    } finally {
      await mounted.unmount();
    }
  });

  it("gives a writer New file / New folder buttons with names", async () => {
    const mounted = await mountOps({ canWrite: true });
    try {
      const labels = ariaLabels(mounted.ops()?.toolbar ?? null);
      expect(labels).toContain(enKb.workspace.fileOps.newEntry.fileTitle);
      expect(labels).toContain(enKb.workspace.fileOps.newEntry.folderTitle);
    } finally {
      await mounted.unmount();
    }
  });

  it("turns a rename and a drag into the document's own move, never a write", async () => {
    const mounted = await mountOps({ canWrite: true });
    try {
      mounted.ops()?.treeProps.onRename?.("guides/alpha.md", "first");
      // The same name is no move.
      mounted.ops()?.treeProps.onRename?.("guides/beta.md", "beta.md");
      mounted.ops()?.treeProps.onMove?.("readme.md", "guides/");
      expect(mounted.started).toEqual([
        [
          { path: "guides/alpha.md" },
          { kind: "move", path: "guides/alpha.md", toPath: "guides/first.md" },
        ],
        [{ path: "readme.md" }, { kind: "move", path: "readme.md", toPath: "guides/readme.md" }],
      ]);
    } finally {
      await mounted.unmount();
    }
  });

  it("maps Delete on a file row to the document's delete confirmation", async () => {
    const mounted = await mountOps({ canWrite: true });
    try {
      const del = key("Delete");
      expect(mounted.ops()?.treeProps.onRowKey?.(file("guides/beta.md"), del.event)).toBe(true);
      expect(del.preventDefault).toHaveBeenCalled();
      expect(mounted.started).toEqual([
        [{ path: "guides/beta.md" }, { kind: "delete", path: "guides/beta.md" }],
      ]);
      // Folders have no Delete; other keys are the tree's.
      const folder: TreeNode = { kind: "folder", path: "guides/", name: "guides", children: [] };
      expect(mounted.ops()?.treeProps.onRowKey?.(folder, key("Delete").event)).toBe(false);
      expect(mounted.ops()?.treeProps.onRowKey?.(file("readme.md"), key("x").event)).toBe(false);
      expect(mounted.started).toHaveLength(1);
    } finally {
      await mounted.unmount();
    }
  });

  it("starts a New document draft, but never over one with unsaved edits", () => {
    const request = { kind: "new" as const, path: "notes.md", markdown: "", images: [] };
    const start = vi.fn();
    const refuse = vi.fn();
    startNewDraft({ newBusy: () => true, start, refuse }, request);
    expect(start).not.toHaveBeenCalled();
    expect(refuse).toHaveBeenCalledOnce();
    startNewDraft({ newBusy: () => false, start, refuse }, request);
    expect(start).toHaveBeenCalledWith({ path: "" }, request);
  });
});
