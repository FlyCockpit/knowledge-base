import enAuth from "@knowledge-base/locales/src/en-US/auth.json";
import enCommon from "@knowledge-base/locales/src/en-US/common.json";
import enValidation from "@knowledge-base/locales/src/en-US/validation.json";
import { createInstance } from "i18next";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SecretReveal } from "@/components/secret-reveal";

const fixture = vi.hoisted(() => ({
  config: undefined as Record<string, unknown> | undefined,
  lang: "en-US",
  search: {} as { redirectTo?: string },
  sessionStatus: "anonymous" as "anonymous" | "pending" | "error",
  resolveRouteSession: vi.fn(),
  bootstrapMutateAsync: vi.fn(),
  bootstrapReset: vi.fn(),
  invalidateQueries: vi.fn(),
  signInEmail: vi.fn(),
  twoFactorEnable: vi.fn(),
  twoFactorVerifyTotp: vi.fn(),
  navigate: vi.fn(),
  announceDocumentIdentity: vi.fn(),
  clearAnonymousOnlyRoute: vi.fn(),
  markAnonymousOnlyRoute: vi.fn(),
  observeDocumentIdentity: vi.fn(() => false),
  replaceDocument: vi.fn(),
  setSessionHint: vi.fn(),
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
}));

const formApis = vi.hoisted(() => new Set<unknown>());
vi.mock("@tanstack/react-form", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tanstack/react-form")>();
  const useForm: typeof actual.useForm = (options) => {
    const form = actual.useForm(options);
    formApis.add(form);
    return form;
  };
  return { ...actual, useForm };
});

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: Record<string, unknown>) => ({
    options,
    useParams: () => ({ lang: fixture.lang }),
    useSearch: () => fixture.search,
  }),
  lazyRouteComponent: (importer: () => Promise<Record<string, unknown>>, name = "default") => ({
    importer,
    name,
  }),
  redirect: (options: unknown) => ({ redirect: options }),
  useNavigate: () => fixture.navigate,
  Link: ({ to, children, className }: { to: string; children: ReactNode; className?: string }) => (
    <a data-to={to} className={className}>
      {children}
    </a>
  ),
}));

vi.mock("@tanstack/react-query", () => ({
  useQuery: () => ({
    data: fixture.config,
    isPending: fixture.config === undefined,
    isLoadingError: false,
    refetch: vi.fn(),
  }),
  useMutation: () => ({
    mutateAsync: fixture.bootstrapMutateAsync,
    reset: fixture.bootstrapReset,
  }),
  useQueryClient: () => ({
    invalidateQueries: fixture.invalidateQueries,
    setQueryData: vi.fn(),
  }),
}));

vi.mock("@/hooks/use-auth-session", () => ({
  useAuthSession: () => ({
    state: { status: fixture.sessionStatus },
    actions: { retry: vi.fn() },
  }),
}));

vi.mock("@/lib/route-session", () => ({
  resolveRouteSession: fixture.resolveRouteSession,
}));

vi.mock("@/lib/auth-client", () => ({
  authClient: {
    signIn: { email: fixture.signInEmail },
    twoFactor: { enable: fixture.twoFactorEnable, verifyTotp: fixture.twoFactorVerifyTotp },
  },
}));

vi.mock("@/lib/document-identity", () => ({
  announceDocumentIdentity: fixture.announceDocumentIdentity,
  clearAnonymousOnlyRoute: fixture.clearAnonymousOnlyRoute,
  markAnonymousOnlyRoute: fixture.markAnonymousOnlyRoute,
  observeDocumentIdentity: fixture.observeDocumentIdentity,
  replaceDocument: fixture.replaceDocument,
}));

vi.mock("@/lib/session-hint", () => ({
  setSessionHint: fixture.setSessionHint,
}));

vi.mock("@/utils/orpc", () => ({
  orpc: {
    appConfig: { queryKey: () => ["appConfig"], queryOptions: () => ({}), call: vi.fn() },
    setup: { bootstrapFirstAdmin: { mutationOptions: () => ({}) } },
  },
}));

vi.mock("@knowledge-base/ui/components/sileo", () => ({
  toast: { error: fixture.toastError, success: fixture.toastSuccess },
}));

vi.mock("@/components/lazy-qr-code", () => ({
  LazyQRCode: ({ value }: { value: string }) => <svg data-testid="totp-qr" data-uri={value} />,
}));

const { Route } = await import("./setup");
type SplitComponent =
  | (() => ReactNode)
  | { importer: () => Promise<Record<string, unknown>>; name: string };
const rawComponent = (Route as unknown as { options: { component: SplitComponent } }).options
  .component;
const Page: () => ReactNode =
  typeof rawComponent === "function"
    ? rawComponent
    : ((await rawComponent.importer())[rawComponent.name] as () => ReactNode);
const beforeLoad = (
  Route as unknown as { options: { beforeLoad: (ctx: unknown) => Promise<void> } }
).options.beforeLoad;

// Minimal in-memory DOM matching apps/web/src/components/auth/auth-form-refocus.test.tsx
// so interactive React DOM tests run in Node with no external DOM library.
class FakeNode {
  childNodes: FakeNode[] = [];
  parentNode: FakeNode | null = null;
  constructor(
    readonly ownerDocument: FakeDocument | null,
    readonly nodeType: number,
    readonly nodeName: string,
  ) {}
  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }
  get lastChild(): FakeNode | null {
    return this.childNodes.at(-1) ?? null;
  }
  get parentElement(): FakeNode | null {
    return this.parentNode?.nodeType === 1 ? this.parentNode : null;
  }
  get nextSibling(): FakeNode | null {
    const siblings = this.parentNode?.childNodes;
    return siblings ? (siblings[siblings.indexOf(this) + 1] ?? null) : null;
  }
  get previousSibling(): FakeNode | null {
    const siblings = this.parentNode?.childNodes;
    return siblings ? (siblings[siblings.indexOf(this) - 1] ?? null) : null;
  }
  get textContent(): string {
    return this.childNodes.map((child) => child.textContent).join("");
  }
  set textContent(text: string) {
    for (const child of this.childNodes) child.parentNode = null;
    this.childNodes = [];
    if (text) this.appendChild(new FakeText(this.ownerDocument, text));
  }
  appendChild<T extends FakeNode>(child: T): T {
    return this.insertBefore(child, null);
  }
  insertBefore<T extends FakeNode>(child: T, ref: FakeNode | null): T {
    child.parentNode?.removeChild(child);
    const at = ref ? this.childNodes.indexOf(ref) : this.childNodes.length;
    this.childNodes.splice(at, 0, child);
    child.parentNode = this;
    return child;
  }
  removeChild<T extends FakeNode>(child: T): T {
    this.childNodes.splice(this.childNodes.indexOf(child), 1);
    child.parentNode = null;
    return child;
  }
  contains(other: FakeNode | null): boolean {
    for (let node = other; node; node = node.parentNode) if (node === this) return true;
    return false;
  }
  getRootNode(): FakeNode {
    let node: FakeNode = this;
    while (node.parentNode) node = node.parentNode;
    return node;
  }
  addEventListener() {}
  removeEventListener() {}
}

class FakeText extends FakeNode {
  constructor(
    doc: FakeDocument | null,
    public nodeValue: string,
    nodeType = 3,
  ) {
    super(doc, nodeType, nodeType === 3 ? "#text" : "#comment");
  }
  get data() {
    return this.nodeValue;
  }
  override get textContent() {
    return this.nodeValue;
  }
  override set textContent(text: string) {
    this.nodeValue = text;
  }
}

class FakeElement extends FakeNode {
  readonly attributes = new Map<string, string>();
  readonly style = { setProperty() {}, removeProperty() {} };
  [property: string]: unknown;
  constructor(
    doc: FakeDocument,
    readonly localName: string,
    readonly namespaceURI: string,
  ) {
    super(doc, 1, localName.toUpperCase());
  }
  get tagName() {
    return this.nodeName;
  }
  setAttribute(name: string, value: unknown) {
    this.attributes.set(name, String(value));
  }
  setAttributeNS(_namespace: string, name: string, value: unknown) {
    this.setAttribute(name, value);
  }
  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }
  hasAttribute(name: string) {
    return this.attributes.has(name);
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
  }
  removeAttributeNS(_namespace: string, name: string) {
    this.removeAttribute(name);
  }
  focus() {}
  select() {}
  blur() {}
}

class FakeDocument extends FakeNode {
  readonly documentElement: FakeElement;
  readonly head: FakeElement;
  readonly body: FakeElement;
  readonly activeElement = null;
  defaultView: unknown = null;
  constructor() {
    super(null, 9, "#document");
    this.documentElement = this.createElement("html");
    this.head = this.createElement("head");
    this.body = this.createElement("body");
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
    this.appendChild(this.documentElement);
  }
  createElement(tag: string) {
    return new FakeElement(this, tag.toLowerCase(), "http://www.w3.org/1999/xhtml");
  }
  createElementNS(ns: string, tag: string) {
    return new FakeElement(this, tag, ns);
  }
  createTextNode(text: string) {
    return new FakeText(this, text, 3);
  }
  createComment(text: string) {
    return new FakeText(this, text, 8);
  }
}

function walkElements(root: FakeNode, out: FakeElement[] = []): FakeElement[] {
  for (const child of root.childNodes) {
    if (child instanceof FakeElement) {
      out.push(child);
      walkElements(child, out);
    }
  }
  return out;
}

function reactPropsOf(el: FakeElement): Record<string, unknown> {
  const key = Object.keys(el).find((k) => k.startsWith("__reactProps$"));
  return (key ? el[key] : {}) as Record<string, unknown>;
}

const i18n = createInstance();
beforeAll(async () => {
  await i18n.init({
    lng: "en-US",
    resources: {
      "en-US": { auth: enAuth, common: enCommon, validation: enValidation },
    },
    interpolation: { escapeValue: false },
    react: { useSuspense: false },
  });
});

let container: FakeElement;
let root: Root;
let locationAssign: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.clearAllMocks();
  formApis.clear();
  fixture.config = undefined;
  fixture.search = {};
  fixture.sessionStatus = "anonymous";
  fixture.resolveRouteSession.mockResolvedValue({ status: "anonymous" });
  locationAssign = vi.fn();

  const doc = new FakeDocument();
  const classes = {
    Node: FakeNode,
    Element: FakeElement,
    HTMLElement: FakeElement,
    HTMLIFrameElement: class {},
  };
  const win = {
    ...classes,
    document: doc,
    location: { pathname: "/en-US/setup", assign: locationAssign },
    addEventListener() {},
    removeEventListener() {},
  };
  doc.defaultView = win;
  vi.stubGlobal("window", win);
  vi.stubGlobal("document", doc);
  for (const [name, value] of Object.entries(classes)) vi.stubGlobal(name, value);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

  container = doc.body.appendChild(doc.createElement("div"));
  root = createRoot(container as unknown as Element);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  vi.unstubAllGlobals();
});

function renderStatic() {
  return renderToStaticMarkup(
    <I18nextProvider i18n={i18n}>
      <Page />
    </I18nextProvider>,
  );
}

async function mountPage() {
  await act(async () => {
    root.render(
      <I18nextProvider i18n={i18n}>
        <Page />
      </I18nextProvider>,
    );
  });
}

type FormApi = {
  setFieldValue: (field: string, value: string) => void;
  handleSubmit: () => Promise<void>;
};

async function fillAccountForm(overrides?: Partial<Record<string, string>>): Promise<FormApi> {
  const values = {
    token: "valid-bootstrap-token-43chars-aaaaaaaaaaaaa",
    name: "Primary Admin",
    email: "admin@example.test",
    password: "a-very-long-password-1234",
    confirmPassword: "a-very-long-password-1234",
    ...overrides,
  };
  const [form] = [...formApis] as FormApi[];
  if (!form) throw new Error("missing TanStack form instance");
  await act(async () => {
    for (const [name, value] of Object.entries(values)) {
      form.setFieldValue(name, value);
    }
  });
  return form;
}

async function fillAndSubmitAccountForm(overrides?: Partial<Record<string, string>>) {
  const form = await fillAccountForm(overrides);
  await act(async () => {
    await form.handleSubmit();
  });
}

async function clickButton(label: string) {
  const btn = walkElements(container).find(
    (el) =>
      el.localName === "button" &&
      (el.textContent.includes(label) || el.getAttribute("aria-label") === label),
  );
  if (!btn) throw new Error(`missing button containing "${label}"`);
  const onClick = reactPropsOf(btn).onClick as (() => void | Promise<void>) | undefined;
  if (!onClick) throw new Error(`button "${label}" has no onClick handler`);
  await act(async () => {
    await onClick();
  });
}

describe("SecretReveal", () => {
  it.each([
    { value: "example-key", maskedValue: "••••••••", multiline: false },
    {
      value: '{\n  "Authorization": "Bearer example-token"\n}',
      maskedValue: '{\n  "Authorization": "Bearer ••••••••"\n}',
      multiline: true,
    },
  ])("starts masked, copies the original, and can show and hide ($multiline)", async (props) => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    await act(async () => {
      root.render(
        <I18nextProvider i18n={i18n}>
          <SecretReveal
            value={props.value}
            label="fixture"
            multiline={props.multiline}
            maskedValue={props.multiline ? props.maskedValue : undefined}
            copyLabel="Copy fixture"
          />
        </I18nextProvider>,
      );
    });
    const display = () =>
      walkElements(container).find((el) => el.localName === (props.multiline ? "pre" : "code"))
        ?.textContent;
    expect(display()).toBe(props.maskedValue);
    await clickButton("Copy fixture");
    expect(writeText).toHaveBeenCalledExactlyOnceWith(props.value);
    expect(display()).toBe(props.maskedValue);
    await clickButton("Show fixture");
    expect(display()).toBe(props.value);
    await clickButton("Copy fixture");
    expect(writeText.mock.calls).toEqual([[props.value], [props.value]]);
    await clickButton("Hide fixture");
    expect(display()).toBe(props.maskedValue);
  });
});

describe("/$lang/setup", () => {
  it("renders the container-log token instructions and account fields when available", () => {
    fixture.config = {
      forceSso: false,
      bootstrapSetupState: "available",
      bootstrapRequiresAdminEmail: false,
    };
    const html = renderStatic();
    expect(html).toContain(enAuth.bootstrapSetup.title);
    expect(html).toContain(enAuth.bootstrapSetup.logHintTitle);
    expect(html).toContain("[bootstrap]");
    expect(html).toContain('name="token"');
    expect(html).toContain('name="name"');
    expect(html).toContain('name="email"');
    expect(html).toContain('name="password"');
    expect(html).toContain('name="confirmPassword"');
    expect(html).not.toContain(enAuth.bootstrapSetup.adminEmailRestriction);
  });

  it("shows the ADMIN_EMAIL hint only when bootstrapRequiresAdminEmail is true", () => {
    fixture.config = {
      forceSso: false,
      bootstrapSetupState: "available",
      bootstrapRequiresAdminEmail: true,
    };
    const html = renderStatic();
    expect(html).toContain(enAuth.bootstrapSetup.adminEmailRestriction);
  });

  it("renders the restart instructions when the boot token has expired", () => {
    fixture.config = {
      forceSso: false,
      bootstrapSetupState: "expired",
      bootstrapRequiresAdminEmail: false,
    };
    const html = renderStatic();
    expect(html).toContain(enAuth.bootstrapSetup.expiredTitle);
    expect(html).toContain(enAuth.bootstrapSetup.expiredDescription);
    expect(html).toContain(enAuth.bootstrapSetup.checkAgain);
    expect(html).not.toContain('name="token"');
  });

  it("renders the completion card with Sign In when an admin already exists", () => {
    fixture.config = {
      forceSso: false,
      bootstrapSetupState: null,
      bootstrapRequiresAdminEmail: false,
    };
    const html = renderStatic();
    expect(html).toContain(enAuth.bootstrapSetup.completeTitle);
    expect(html).toContain('data-to="/$lang/login"');
    expect(html).not.toContain('name="token"');
  });

  it("redirects authenticated users and FORCE_SSO in beforeLoad", async () => {
    const ctx = (config: Record<string, unknown>) => ({
      context: { queryClient: { ensureQueryData: async () => config } },
      params: { lang: "en-US" },
      search: {},
    });

    await expect(beforeLoad(ctx({ forceSso: false }))).resolves.toBeUndefined();
    await expect(beforeLoad(ctx({ forceSso: true }))).rejects.toMatchObject({
      redirect: { to: "/$lang/login" },
    });

    fixture.resolveRouteSession.mockResolvedValueOnce({
      status: "authenticated",
      session: { user: { id: "u1" } },
    });
    await expect(beforeLoad(ctx({ forceSso: false }))).rejects.toMatchObject({
      redirect: { href: "/en-US/kbs" },
    });
  });

  it.each([
    ["BOOTSTRAP_TOKEN_INVALID", enAuth.bootstrapSetup.invalidToken],
    ["BOOTSTRAP_EMAIL_NOT_ALLOWED", enAuth.bootstrapSetup.emailNotAllowed],
    ["BOOTSTRAP_EMAIL_TAKEN", enAuth.bootstrapSetup.emailTaken],
  ])("maps %s to an inline field error and resets mutation state", async (code, message) => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      fixture.config = {
        forceSso: false,
        bootstrapSetupState: "available",
        bootstrapRequiresAdminEmail: false,
      };
      fixture.bootstrapMutateAsync.mockRejectedValueOnce({ code });
      await mountPage();
      await fillAndSubmitAccountForm();
      expect(container.textContent).toContain(message);
      expect(fixture.bootstrapReset).toHaveBeenCalledTimes(1);
      expect(fixture.signInEmail).not.toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
    }
  });

  it("transitions Step 1 → Step 2 optional TOTP enrollment and finishes to APP_HOME", async () => {
    fixture.config = {
      forceSso: false,
      bootstrapSetupState: "available",
      bootstrapRequiresAdminEmail: false,
    };
    fixture.bootstrapMutateAsync.mockResolvedValueOnce({ success: true });
    fixture.signInEmail.mockResolvedValueOnce({
      data: { user: { id: "admin-1" } },
      error: null,
    });
    const secret = "JBSWY3DPEHPK3PXP";
    const totpURI = `otpauth://totp/KnowledgeBase:admin@example.test?secret=${secret}&issuer=KnowledgeBase`;
    fixture.twoFactorEnable.mockResolvedValueOnce({
      data: {
        method: "totp",
        totpURI,
        backupCodes: ["CODE-1", "CODE-2"],
      },
      error: null,
    });
    fixture.twoFactorVerifyTotp.mockResolvedValueOnce({ data: { status: true }, error: null });

    await mountPage();
    await fillAndSubmitAccountForm();

    expect(fixture.bootstrapReset).toHaveBeenCalledTimes(1);
    expect(fixture.clearAnonymousOnlyRoute).toHaveBeenCalledTimes(1);
    expect(fixture.signInEmail).toHaveBeenCalledWith({
      email: "admin@example.test",
      password: "a-very-long-password-1234",
    });
    expect(fixture.observeDocumentIdentity).toHaveBeenCalledWith("admin-1");
    expect(fixture.replaceDocument).not.toHaveBeenCalled();
    expect(fixture.announceDocumentIdentity).toHaveBeenCalledWith("admin-1");
    expect(fixture.invalidateQueries).toHaveBeenCalledWith({ queryKey: ["appConfig"] });
    expect(fixture.clearAnonymousOnlyRoute.mock.invocationCallOrder[0]).toBeLessThan(
      fixture.signInEmail.mock.invocationCallOrder[0] ?? 0,
    );
    expect(fixture.observeDocumentIdentity.mock.invocationCallOrder[0]).toBeLessThan(
      fixture.invalidateQueries.mock.invocationCallOrder[0] ?? 0,
    );
    expect(container.textContent).toContain(enAuth.bootstrapSetup.totpTitle);

    await clickButton(enAuth.bootstrapSetup.totpStart);
    expect(fixture.twoFactorEnable).toHaveBeenCalledWith({
      password: "a-very-long-password-1234",
      method: "totp",
    });
    const elements = walkElements(container);
    const qr = elements.find((el) => el.getAttribute("data-testid") === "totp-qr");
    expect(qr?.getAttribute("data-uri")).toBe(totpURI);
    expect(elements.find((el) => el.localName === "code")?.textContent).toBe("••••••••");
    expect(elements.find((el) => el.localName === "pre")?.textContent).toBe("••••••••\n••••••••");
    expect(container.textContent).not.toContain(secret);
    expect(container.textContent).not.toContain("CODE-1");
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    await clickButton(enAuth.twoFactor.copySecretAriaLabel);
    await clickButton(enAuth.twoFactor.copyBackupCodesAriaLabel);
    expect(writeText.mock.calls).toEqual([[secret], ["CODE-1\nCODE-2"]]);
    await clickButton("Show setup key");
    expect(container.textContent).toContain(secret);
    expect(container.textContent).not.toContain("CODE-1");
    await clickButton("Hide setup key");
    await clickButton("Show backup codes");
    expect(container.textContent).not.toContain(secret);
    expect(container.textContent).toContain("CODE-1\nCODE-2");
    await clickButton("Hide backup codes");

    const codeInput = walkElements(container).find(
      (el) => el.localName === "input" && el.getAttribute("id") === "setup-verify-code",
    );
    if (!codeInput) throw new Error("missing TOTP verification input");
    const onChange = reactPropsOf(codeInput).onChange as
      | ((e: { target: { value: string }; currentTarget: { value: string } }) => void)
      | undefined;
    if (!onChange) throw new Error("missing onChange on TOTP verification input");
    await act(async () => {
      onChange({ target: { value: "123456" }, currentTarget: { value: "123456" } });
    });

    await clickButton(enAuth.bootstrapSetup.totpFinish);
    expect(fixture.twoFactorVerifyTotp).toHaveBeenCalledWith({ code: "123456" });
    expect(locationAssign).toHaveBeenCalledWith("/en-US/kbs");
  });

  it("allows skipping optional TOTP on Step 2 and redirects to safeRedirectTo", async () => {
    fixture.config = {
      forceSso: false,
      bootstrapSetupState: "available",
      bootstrapRequiresAdminEmail: false,
    };
    fixture.search = { redirectTo: "/en-US/admin" };
    fixture.bootstrapMutateAsync.mockResolvedValueOnce({ success: true });
    fixture.signInEmail.mockResolvedValueOnce({
      data: { user: { id: "admin-1" } },
      error: null,
    });

    await mountPage();
    await fillAndSubmitAccountForm();
    await clickButton(enAuth.bootstrapSetup.totpSkip);
    expect(fixture.twoFactorEnable).not.toHaveBeenCalled();
    expect(locationAssign).toHaveBeenCalledWith("/en-US/admin");
  });

  it("replaces the document and aborts Step 2 when a concurrent peer sign-in changed identity", async () => {
    fixture.config = {
      forceSso: false,
      bootstrapSetupState: "available",
      bootstrapRequiresAdminEmail: false,
    };
    fixture.bootstrapMutateAsync.mockResolvedValueOnce({ success: true });
    let resolveSignIn!: (value: { data: { user: { id: string } }; error: null }) => void;
    fixture.signInEmail.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveSignIn = resolve;
      }),
    );
    fixture.observeDocumentIdentity.mockReturnValueOnce(true);

    await mountPage();
    const form = await fillAccountForm();
    let submitPromise!: Promise<void>;
    await act(async () => {
      submitPromise = form.handleSubmit();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(fixture.signInEmail).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolveSignIn({ data: { user: { id: "new-admin" } }, error: null });
      await submitPromise;
    });

    expect(fixture.observeDocumentIdentity).toHaveBeenCalledWith("new-admin");
    expect(fixture.replaceDocument).toHaveBeenCalledTimes(1);
    expect(fixture.announceDocumentIdentity).not.toHaveBeenCalled();
    expect(fixture.invalidateQueries).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain(enAuth.bootstrapSetup.totpTitle);
  });

  it("falls back to /$lang/login when automatic sign-in fails after admin creation", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      fixture.config = {
        forceSso: false,
        bootstrapSetupState: "available",
        bootstrapRequiresAdminEmail: false,
      };
      fixture.bootstrapMutateAsync.mockResolvedValueOnce({ success: true });
      fixture.signInEmail.mockResolvedValueOnce({
        data: null,
        error: { message: "network glitch" },
      });

      await mountPage();
      await fillAndSubmitAccountForm();

      expect(fixture.markAnonymousOnlyRoute).toHaveBeenCalled();
      expect(fixture.invalidateQueries).toHaveBeenCalledWith({ queryKey: ["appConfig"] });
      expect(fixture.navigate).toHaveBeenCalledWith({
        to: "/$lang/login",
        params: { lang: "en-US" },
        search: { redirectTo: undefined },
      });
    } finally {
      consoleError.mockRestore();
    }
  });

  it("redirects to /$lang/login?twoFactor=true without entering Step 2 when sign-in returns a 2FA challenge", async () => {
    fixture.config = {
      forceSso: false,
      bootstrapSetupState: "available",
      bootstrapRequiresAdminEmail: false,
    };
    fixture.bootstrapMutateAsync.mockResolvedValueOnce({ success: true });
    fixture.signInEmail.mockResolvedValueOnce({
      data: { twoFactorRedirect: true },
      error: null,
    });

    await mountPage();
    await fillAndSubmitAccountForm();

    expect(fixture.setSessionHint).not.toHaveBeenCalled();
    expect(fixture.announceDocumentIdentity).not.toHaveBeenCalled();
    expect(fixture.markAnonymousOnlyRoute).toHaveBeenCalled();
    expect(fixture.invalidateQueries).toHaveBeenCalledWith({ queryKey: ["appConfig"] });
    expect(fixture.navigate).toHaveBeenCalledWith({
      to: "/$lang/login",
      params: { lang: "en-US" },
      search: { redirectTo: undefined, twoFactor: "true" },
    });
    expect(container.textContent).not.toContain(enAuth.bootstrapSetup.totpTitle);
  });
});
