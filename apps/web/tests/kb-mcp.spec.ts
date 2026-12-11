import { randomUUID } from "node:crypto";
import { expect, type Page, type Route, test } from "@playwright/test";
import type { KbBrowserFixtureData } from "../../../packages/test-utils/src/kb/browser";

const raw = process.env.KB_BROWSER_FIXTURE;
if (!raw) throw new Error("Run through pnpm test:kb -- browser");
const fx = JSON.parse(raw) as KbBrowserFixtureData;

type State = {
  grants: {
    id: string;
    clientId: string;
    revokedAt: string | null;
    acl: { kbId: string; bits: string[] }[];
    consentIntents: { nonce: string; approvedAt: string | null }[];
  }[];
  tokens: { id: string; name: string; revokedAt: string | null }[];
};
async function state(page: Page): Promise<State> {
  const response = await page.request.get(`${fx.origin}/fixture/mcp/state`);
  expect(response.ok()).toBe(true);
  return response.json();
}
async function start(page: Page, options: { loopbackPort?: number } = {}) {
  const name = `App ${randomUUID()}`;
  const query = new URLSearchParams({ name });
  if (options.loopbackPort) query.set("loopbackPort", String(options.loopbackPort));
  const response = await page.request.get(`${fx.origin}/fixture/mcp/start?${query}`);
  expect(response.ok()).toBe(true);
  return { ...((await response.json()) as { clientId: string; url: string }), name };
}
async function navigate(page: Page, href: string) {
  await page.evaluate(async (url) => {
    const router = (
      window as unknown as {
        __mcpRouter: { history: { push(url: string): void }; load(): Promise<void> };
      }
    ).__mcpRouter;
    // Raw signed URLs cannot pass through stringifySearch (which folds repeated ba_param).
    const target = new URL(url);
    router.history.push(target.pathname + target.search);
    await router.load();
  }, href);
}
async function review(page: Page, request: Awaited<ReturnType<typeof start>>) {
  await page.goto(request.url);
  await expect(page.getByText(`Authorize ${request.name}`, { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Approve", exact: true })).toBeEnabled();
}
function deferred() {
  let release = () => {};
  const promise = new Promise<void>((done) => {
    release = done;
  });
  return { promise, release };
}
async function hold(page: Page, pattern: string, fault?: (route: Route) => Promise<void>) {
  const ready = deferred();
  const delivery = deferred();
  let body = "";
  await page.route(pattern, async (route) => {
    await fault?.(route);
    const response = await route.fetch();
    expect(response.status()).toBe(fault ? 400 : 200);
    body = await response.text();
    ready.release();
    await delivery.promise;
    await route.fulfill({ response });
  });
  return { ready: ready.promise, release: delivery.release, body: () => body };
}
test.beforeEach(async ({ page }) => {
  page.on("pageerror", (error) => console.error(`MCP browser page error: ${error.message}`));
  await page.context().addCookies([
    { ...fx.cookie, url: fx.origin, httpOnly: true },
    { ...fx.mcp.cookie, url: fx.origin, httpOnly: true },
  ]);
  await page.route("https://client.invalid/cb**", (route) =>
    route.fulfill({ body: "App callback" }),
  );
});

test("provider refusal after commit shows saved approval and offers Settings revocation", async ({
  page,
}) => {
  const request = await start(page);
  await review(page, request);
  await page.route("**/api/auth/oauth2/consent", async (route) => {
    await page.request.post(`${fx.origin}/fixture/mcp/disable-client?clientId=${request.clientId}`);
    await route.continue();
  });
  await page.getByRole("button", { name: "Approve", exact: true }).click();
  await expect(
    page.getByText("Approval saved; connection incomplete", { exact: true }),
  ).toBeVisible();
  const grant = (await state(page)).grants.find((g) => g.clientId === request.clientId)!;
  expect(grant.revokedAt).toBeNull();
  expect(grant.consentIntents[0]?.approvedAt).toBeTruthy();
  await expect(page.getByText(/Nothing was approved/)).toHaveCount(0);
  await page.getByRole("link", { name: "Review connected apps" }).click();
  await expect(page.getByText(request.clientId, { exact: true })).toBeVisible();
  const row = page.locator("li").filter({ has: page.getByText(request.clientId, { exact: true }) });
  // The row's control names the app (its client name).
  await row.getByRole("button", { name: /^Revoke / }).click();
  const dialog = page.getByRole("alertdialog");
  await dialog.getByPlaceholder(request.clientId).fill(request.clientId);
  await dialog.getByRole("button", { name: "Revoke", exact: true }).press("Enter");
  await expect
    .poll(async () => (await state(page)).grants.find((g) => g.id === grant.id)?.revokedAt)
    .toBeTruthy();
});

test("reply-lost approval retries and re-entry preserve nonce and exact committed ACL", async ({
  page,
}) => {
  const request = await start(page);
  await review(page, request);
  // Per-KB boxes are named "<KB name>: Read".
  await page
    .getByRole("checkbox", { name: /: Read$/ })
    .first()
    .press("Space");
  const inputs: string[] = [];
  const callback = async (route: Route) => {
    inputs.push(route.request().postData() ?? "");
    const response = await route.fetch();
    expect(response.status()).toBe(200);
    await route.abort("failed");
  };
  await page.route("**/rpc/mcpConsent/approve", callback);
  await page.getByRole("button", { name: "Approve", exact: true }).click();
  await expect(page.getByText("We couldn't confirm the approval", { exact: true })).toBeVisible();
  const original = (await state(page)).grants.find((g) => g.clientId === request.clientId)!;
  expect(original.acl).toHaveLength(1);
  // Reload loses component memory; the server's receipt still supplies the exact selection.
  await page.reload();
  await expect(
    page.getByText("Approval saved; connection incomplete", { exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Retry the same selection" }).click();
  await expect.poll(() => inputs.length).toBe(2);
  const after = (await state(page)).grants.filter((g) => g.clientId === request.clientId);
  expect(after).toHaveLength(1);
  expect(after[0]?.id).toBe(original.id);
  expect(after[0]?.acl).toEqual(original.acl);
  expect(after[0]?.consentIntents[0]?.nonce).toBe(original.consentIntents[0]?.nonce);
  expect(JSON.parse(inputs[1]!).json.nonce).toBe(JSON.parse(inputs[0]!).json.nonce);
  await page.unroute("**/rpc/mcpConsent/approve", callback);
  await page.getByRole("button", { name: "Retry the same selection" }).click();
  await expect(page).toHaveURL(/https:\/\/client.invalid\/cb\?code=/);
});

test("same-route signed-request replacement clears every selection", async ({ page }) => {
  const a = await start(page);
  const b = await start(page);
  await review(page, a);
  // Per-KB boxes are named "<KB name>: Read".
  await page
    .getByRole("checkbox", { name: /: Read$/ })
    .first()
    .press("Space");
  await navigate(page, b.url);
  await expect(page.getByText(`Authorize ${b.name}`, { exact: true })).toBeVisible();
  await expect(page.getByRole("checkbox", { checked: true })).toHaveCount(0);
  await expect(page.getByText(/No knowledge bases selected/)).toBeVisible();
});

test("a replaced approval completion cannot continue or overwrite the newer review", async ({
  page,
}) => {
  const a = await start(page);
  const b = await start(page);
  await review(page, a);
  let continuations = 0;
  page.on("request", (req) => {
    if (req.url().endsWith("/api/auth/oauth2/consent")) continuations += 1;
  });
  const held = await hold(page, "**/rpc/mcpConsent/approve");
  try {
    await page.getByRole("button", { name: "Approve", exact: true }).click();
    await held.ready;
    await navigate(page, b.url);
    const delivered = page.waitForResponse((r) => r.url().endsWith("/rpc/mcpConsent/approve"));
    held.release();
    await delivered;
    await settled(page);
    await expect(page.getByText(`Authorize ${b.name}`, { exact: true })).toBeVisible();
    await expect(page.getByRole("checkbox", { checked: true })).toHaveCount(0);
    await expect.poll(() => continuations).toBe(0);
    expect((await state(page)).grants.some((g) => g.clientId === a.clientId)).toBe(true);
  } finally {
    held.release();
  }
});

for (const mode of ["success-unmount", "failure-replace", "success-replace"] as const) {
  test(`late provider ${mode} cannot navigate or overwrite the current request`, async ({
    page,
  }) => {
    const a = await start(page);
    const b = await start(page);
    await review(page, a);
    const held = await hold(
      page,
      "**/api/auth/oauth2/consent",
      mode === "failure-replace"
        ? async () => {
            await page.request.post(
              `${fx.origin}/fixture/mcp/disable-client?clientId=${a.clientId}`,
            );
          }
        : undefined,
    );
    try {
      await page.getByRole("button", { name: "Approve", exact: true }).click();
      await held.ready;
      const destination = mode === "success-unmount" ? `${fx.origin}/mcp-exit` : b.url;
      await navigate(page, destination);
      const delivered = page.waitForResponse((r) => r.url().endsWith("/api/auth/oauth2/consent"));
      held.release();
      await delivered;
      await page.evaluate(
        () =>
          new Promise<void>((done) =>
            requestAnimationFrame(() => requestAnimationFrame(() => done())),
          ),
      );
      if (mode === "success-unmount") {
        await expect(page).toHaveURL(`${fx.origin}/mcp-exit`);
        await expect(page.getByText("Fixture exit", { exact: true })).toBeVisible();
      } else {
        await expect(page.getByText(`Authorize ${b.name}`, { exact: true })).toBeVisible();
        await expect(page.getByRole("button", { name: "Approve", exact: true })).toBeEnabled();
        await expect(page.getByRole("checkbox", { checked: true })).toHaveCount(0);
      }
    } finally {
      held.release();
    }
  });
}

/** The Create token page's own submit button (the list page's "Create token" opens the page). */
const mintButton = (page: Page) =>
  page.locator('form[data-slot="form-page"]').getByRole("button", { name: "Create token" });

async function openMint(page: Page, name: string) {
  await page.goto(`${fx.origin}/en-US/settings/mcp`);
  await page.getByRole("button", { name: "Create token", exact: true }).click();
  // A page of its own, deep-linkable.
  await expect(page).toHaveURL(/\/en-US\/settings\/mcp\/new$/);
  await page.getByRole("textbox", { name: "Token name", exact: true }).fill(name);
  // It starts on Read (read-only); no knowledge base is preselected.
  const purpose = page.getByRole("radiogroup", { name: "What should this token do?" });
  await expect(purpose.getByRole("radio", { checked: true })).toHaveCount(1);
  await expect(purpose.getByRole("radio", { name: "Read", exact: true })).toBeChecked();
  await expect(page.getByRole("checkbox", { checked: true })).toHaveCount(0);
  await expect(mintButton(page)).toBeEnabled();
  // The action bar says what Create will make.
  await expect(page.getByTestId("create-note")).toContainText("Read");
  await expect(page.getByTestId("create-note")).toContainText("Expires in 90 days");
}
/** Scroll the page scroller part way down and return where it is. */
async function scrollMainDown(page: Page) {
  return page.evaluate(() => {
    const main = document.querySelector<HTMLElement>('[data-scroll-restoration-id="app-main"]')!;
    main.scrollTop = 160;
    return main.scrollTop;
  });
}
const mainScrollTop = (page: Page) =>
  page.evaluate(
    () => document.querySelector<HTMLElement>('[data-scroll-restoration-id="app-main"]')!.scrollTop,
  );

async function caches(page: Page) {
  return page.evaluate(() => {
    const client = (
      window as unknown as { __kbQueryClient: import("@tanstack/react-query").QueryClient }
    ).__kbQueryClient;
    return JSON.stringify({
      queries: client
        .getQueryCache()
        .getAll()
        .map((q) => q.state.data),
      mutations: client
        .getMutationCache()
        .getAll()
        .map((m) => m.state.data),
    });
  });
}

async function settled(page: Page) {
  await expect
    .poll(() =>
      page.evaluate(() => {
        const client = (
          window as unknown as { __kbQueryClient: import("@tanstack/react-query").QueryClient }
        ).__kbQueryClient;
        return client
          .getMutationCache()
          .getAll()
          .some((m) => m.state.status === "pending");
      }),
    )
    .toBe(false);
  await page.evaluate(
    () =>
      new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))),
  );
}

test("reply-lost PAT mint refreshes the list and requires unrecoverable-token revocation", async ({
  page,
}) => {
  const name = `Lost ${randomUUID()}`;
  await openMint(page, name);
  await page.route("**/rpc/mcpTokens/create", async (route) => {
    expect((await route.fetch()).status()).toBe(200);
    await route.abort("failed");
  });
  await mintButton(page).click();
  await expect(page.getByRole("alert")).toContainText("We could not confirm whether");
  await expect(page.getByRole("alert")).toContainText("revoke it before trying again");
  await expect(page.getByRole("alert")).toContainText("Go back to the list");
  await expect(mintButton(page)).toBeDisabled();
  const token = (await state(page)).tokens.find((t) => t.name === name)!;
  expect(token.revokedAt).toBeNull();
  await page.getByRole("link", { name: "Cancel", exact: true }).click();
  await expect(page.getByText(name, { exact: true })).toBeVisible();
  const row = page.locator("li").filter({ has: page.getByText(name, { exact: true }) });
  await row.getByRole("button", { name: `Revoke ${name}`, exact: true }).click();
  const confirm = page.getByRole("alertdialog");
  await confirm.getByPlaceholder(name).fill(name);
  await confirm.getByRole("button", { name: "Revoke", exact: true }).press("Enter");
  await expect
    .poll(async () => (await state(page)).tokens.find((t) => t.id === token.id)?.revokedAt)
    .toBeTruthy();
  expect(await caches(page)).not.toContain("kbp_");
});

test("offline, Create token sends nothing and says so instead of the could-not-confirm state", async ({
  page,
}) => {
  const name = `Offline ${randomUUID()}`;
  await openMint(page, name);
  let sent = 0;
  page.on("request", (request) => {
    if (request.url().endsWith("/rpc/mcpTokens/create")) sent += 1;
  });
  await page.context().setOffline(true);
  try {
    const create = mintButton(page);
    await create.click();
    // In the sticky action bar, where Create was pressed, however far the page scrolled.
    const alert = page.locator('[data-slot="form-action-bar"]').getByRole("alert");
    await expect(alert).toContainText("You're offline");
    await expect(alert).toBeInViewport();
    await expect(page.getByText("We could not confirm whether", { exact: false })).toHaveCount(0);
    await expect(create).toBeEnabled();
    expect(sent).toBe(0);
  } finally {
    await page.context().setOffline(false);
  }
  // Back online, the same draft creates the token.
  await mintButton(page).click();
  await expect.poll(async () => (await state(page)).tokens.some((t) => t.name === name)).toBe(true);
  expect(sent).toBe(1);
});

test("pending close/reopen does not reveal the old secret or replace a newer draft", async ({
  page,
}) => {
  await openMint(page, `Pending ${randomUUID()}`);
  const held = await hold(page, "**/rpc/mcpTokens/create");
  try {
    await mintButton(page).click();
    await held.ready;
    const secret = (JSON.parse(held.body()) as { json: { secret: string } }).json.secret;
    expect(secret).toMatch(/^kbp_/);
    // Leaving the page drops its mutation; coming back starts a new draft.
    await page.getByRole("link", { name: "Cancel", exact: true }).click();
    await page.getByRole("button", { name: "Create token", exact: true }).click();
    await expect(page).toHaveURL(/\/en-US\/settings\/mcp\/new$/);
    const name = `New draft ${randomUUID()}`;
    await page.getByRole("textbox", { name: "Token name", exact: true }).fill(name);
    // A short window, so the new draft's page scrolls.
    await page.setViewportSize({ width: 1280, height: 500 });
    const scrolled = await scrollMainDown(page);
    expect(scrolled).toBeGreaterThan(0);
    const delivered = page.waitForResponse((r) => r.url().endsWith("/rpc/mcpTokens/create"));
    held.release();
    await delivered;
    await settled(page);
    // The abandoned mint's success does not touch the page that is open now.
    expect(await mainScrollTop(page)).toBe(scrolled);
    await expect.poll(async () => (await caches(page)).includes(secret)).toBe(false);
    await expect(page.getByRole("textbox", { name: "Token name", exact: true })).toHaveValue(name);
    await expect(page.getByRole("checkbox", { checked: true })).toHaveCount(0);
    // Only the new draft's own default (Read) is chosen.
    await expect(page.getByRole("radio", { checked: true })).toHaveCount(1);
    await expect(page.getByRole("radio", { name: "Read", exact: true })).toBeChecked();
    await expect(page.getByText(secret, { exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Copy token" })).toHaveCount(0);
  } finally {
    held.release();
  }
});

test("empty/default PAT creation by keyboard submits once and clears the secret on close", async ({
  page,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: fx.origin });
  const name = `Normal ${randomUUID()}`;
  await openMint(page, name);
  const inputs: string[] = [];
  page.on("request", (req) => {
    if (req.url().endsWith("/rpc/mcpTokens/create")) inputs.push(req.postData() ?? "");
  });
  await page.getByRole("textbox", { name: "Token name", exact: true }).press("Enter");
  const copyToken = page.getByRole("button", { name: "Copy token", exact: true });
  const tokenReveal = page.locator("[data-secret-reveal]").filter({ has: copyToken });
  const tokenField = tokenReveal.locator('[data-slot="copy-field-value"]');
  await expect(tokenField).toHaveText("••••••••");
  await copyToken.click();
  const clipboard = () => page.evaluate(() => navigator.clipboard.readText());
  await expect.poll(clipboard).toMatch(/^kbp_/);
  const token = await clipboard();
  // The reveal ends with the next step: connecting a client, the token kept out of the command.
  await expect(page.getByRole("heading", { name: "Next: connect your client" })).toBeVisible();
  await expect(page.getByText(/read -rs KB_MCP_TOKEN/)).toBeVisible();
  await page.getByRole("button", { name: "Other clients", exact: true }).click();
  const copyConfig = page.getByRole("button", {
    name: "Copy the Other clients setup",
    exact: true,
  });
  const configReveal = page.locator("[data-secret-reveal]").filter({ has: copyConfig });
  const config = configReveal.locator('[data-slot="code-snippet-pre"]');
  await expect(config).toContainText("Bearer ••••••••");
  await expect(config).not.toContainText(token);
  await copyConfig.click();
  await expect.poll(clipboard).toContain(`Bearer ${token}`);
  const fullConfig = await clipboard();
  await configReveal.getByRole("button", { name: "Show MCP configuration", exact: true }).click();
  expect(await config.textContent()).toBe(fullConfig);
  await expect(tokenField).toHaveText("••••••••");
  await configReveal.getByRole("button", { name: "Hide MCP configuration", exact: true }).click();
  await expect(config).toContainText("Bearer ••••••••");
  await tokenReveal.getByRole("button", { name: "Show token", exact: true }).click();
  await expect(tokenField).toHaveText(token);
  await expect(config).toContainText("Bearer ••••••••");
  await tokenReveal.getByRole("button", { name: "Hide token", exact: true }).click();
  expect(inputs).toHaveLength(1);
  const input = (
    JSON.parse(inputs[0]!) as {
      json: {
        acl: unknown[];
        scopes: string[];
        toolGroups: string[];
        allowCreate: boolean;
        createdKbBits: unknown[];
        expiresAt: string;
      };
    }
  ).json;
  expect(input).toMatchObject({
    acl: [],
    scopes: ["mcp:read"],
    // A new connection starts on the Read preset.
    toolGroups: ["read"],
    allowCreate: false,
    createdKbBits: [],
  });
  expect(Math.round((Date.parse(input.expiresAt) - Date.now()) / 86_400_000)).toBe(90);
  await page.getByRole("link", { name: "Done", exact: true }).click();
  await expect(page).toHaveURL(/\/en-US\/settings\/mcp$/);
  await expect.poll(async () => (await caches(page)).includes("kbp_")).toBe(false);
});

test("a native client's portless loopback registration completes on its listening port", async ({
  page,
}) => {
  // Codex registers http://127.0.0.1/callback and listens on a random free port.
  const port = 49152 + Math.floor(Math.random() * 16000);
  await page.route(`http://127.0.0.1:${port}/callback**`, (route) =>
    route.fulfill({ body: "Native callback" }),
  );
  const request = await start(page, { loopbackPort: port });
  await review(page, request);
  await page.getByRole("button", { name: "Approve", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`^http://127\\.0\\.0\\.1:${port}/callback\\?code=`));
  const grant = (await state(page)).grants.find((g) => g.clientId === request.clientId)!;
  expect(grant.revokedAt).toBeNull();
  expect(grant.consentIntents[0]?.approvedAt).toBeTruthy();
});

test("fresh OAuth denial returns the real access_denied callback without a grant", async ({
  page,
}) => {
  const request = await start(page);
  await review(page, request);
  await page.getByRole("button", { name: "Deny", exact: true }).click();
  await expect(page).toHaveURL(/https:\/\/client.invalid\/cb\?error=access_denied/);
  // Callback is cross-origin; use the fixture-cookie API context for durable inspection.
  expect((await state(page)).grants.some((g) => g.clientId === request.clientId)).toBe(false);
});

test("OAuth filtering and permission pages survive count changes and unchanged-preview tail replacement", async ({
  page,
}) => {
  const response = await page.request.post(`${fx.origin}/fixture/mcp/inventory`);
  expect(response.ok()).toBe(true);
  const seeded = (await response.json()) as { clientId: string; lastKb: string };
  // Every fixture KB is readable, so its permission row shows the KB's name.
  const kbLabel = (kbId: string) => `Permission fixture ${kbId}`;
  await page.goto(`${fx.origin}/en-US/settings/mcp`);
  await expect(page.getByText(seeded.clientId, { exact: true })).toBeVisible();
  const row = page.locator("li").filter({ has: page.getByText(seeded.clientId, { exact: true }) });
  await expect(row.locator("ul > li")).toHaveCount(256);
  await expect(
    row.getByText("More knowledge base permissions exist. Load more to inspect them."),
  ).toBeVisible();
  await row.getByRole("button", { name: "Load more", exact: true }).click();
  await expect(row.locator("ul > li")).toHaveCount(257);
  await expect(row.getByText(kbLabel(seeded.lastKb), { exact: true })).toBeVisible();
  await expect(row.getByRole("button", { name: "Load more", exact: true })).toHaveCount(0);
  expect((await page.request.post(`${fx.origin}/fixture/mcp/inventory?append=true`)).ok()).toBe(
    true,
  );
  await page.evaluate(async () => {
    const w = window as unknown as {
      __kbQueryClient: import("@tanstack/react-query").QueryClient;
      __mcpGrantQueryKey: unknown[];
    };
    await w.__kbQueryClient.invalidateQueries({ queryKey: w.__mcpGrantQueryKey });
  });
  await expect(row.getByRole("button", { name: "Load more", exact: true })).toBeVisible();
  await row.getByRole("button", { name: "Load more", exact: true }).click();
  await expect(row.locator("ul > li")).toHaveCount(258);
  await expect(row.getByText(kbLabel("z".repeat(24)), { exact: true })).toBeVisible();
  expect(
    (await page.request.post(`${fx.origin}/fixture/mcp/inventory?replaceTail=true`)).ok(),
  ).toBe(true);
  await page.evaluate(async () => {
    const w = window as unknown as {
      __kbQueryClient: import("@tanstack/react-query").QueryClient;
      __mcpGrantQueryKey: unknown[];
    };
    // Refetch only the outer list; a previously complete tail must be abandoned.
    await w.__kbQueryClient.invalidateQueries({ queryKey: w.__mcpGrantQueryKey });
  });
  await expect(row.locator("ul > li")).toHaveCount(256);
  await expect(row.getByRole("button", { name: "Load more", exact: true })).toBeVisible();
  await row.getByRole("button", { name: "Load more", exact: true }).click();
  await expect(row.locator("ul > li")).toHaveCount(258);
  await expect(row.getByText(kbLabel("z".repeat(24)), { exact: true })).toHaveCount(0);
  await expect(row.getByText(kbLabel(seeded.lastKb), { exact: true })).toHaveCount(0);
  await expect(row.getByText(kbLabel("w".repeat(24)), { exact: true })).toBeVisible();
  await expect(row.getByText(kbLabel("y".repeat(24)), { exact: true })).toBeVisible();
});

test("MCP access leads with this server's URL and per-client setup, OAuth first", async ({
  page,
}) => {
  await page.goto(`${fx.origin}/en-US/settings/mcp`);
  const card = page.getByRole("region", { name: "Connect an AI client" });
  await expect(card.getByText(`${fx.origin}/mcp`, { exact: true })).toBeVisible();
  await expect(
    card.getByText(`claude mcp add --transport http kb ${fx.origin}/mcp`, { exact: true }),
  ).toBeVisible();
  await card.getByRole("button", { name: "Codex", exact: true }).click();
  await expect(card.getByText(/codex mcp login kb/)).toBeVisible();
  await expect(card.getByRole("link", { name: /MCP guide/ })).toHaveAttribute(
    "href",
    /github\.com\/FlyCockpit\/knowledge-base\/.+\/docs\/mcp\.md$/,
  );
  // Clients that can't sign in get a token from the same place.
  await card.getByRole("button", { name: "Use a token instead", exact: true }).click();
  await expect(page).toHaveURL(/\/en-US\/settings\/mcp\/new$/);
  await expect(page.getByRole("radiogroup", { name: "What should this token do?" })).toBeVisible();
});

/** The Create API key page, with a name and the reach that needs no knowledge base. */
async function openKeyPage(page: Page, name: string) {
  await page.goto(`${fx.origin}/en-US/settings/api-keys`);
  await page.getByRole("button", { name: "Create API key", exact: true }).click();
  await expect(page).toHaveURL(/\/en-US\/settings\/api-keys\/new$/);
  // Read on chosen knowledge bases, none chosen for you, no capability.
  await expect(
    page.getByRole("radio", { name: "Chosen knowledge bases", exact: true }),
  ).toBeChecked();
  await expect(page.getByRole("radio", { name: "Read", exact: true })).toBeChecked();
  await expect(page.getByRole("checkbox", { checked: true })).toHaveCount(0);
  await page.getByRole("textbox", { name: "Key name", exact: true }).fill(name);
  await page.getByRole("radio", { name: "All knowledge bases I can access", exact: true }).check();
}
const keyButton = (page: Page) =>
  page.locator('form[data-slot="form-page"]').getByRole("button", { name: "Create key" });

test("API key page: a reply that lands after leaving never reveals its secret", async ({
  page,
}) => {
  await openKeyPage(page, `Pending key ${randomUUID()}`);
  const held = await hold(page, "**/rpc/apiKeys/create");
  try {
    await keyButton(page).click();
    await held.ready;
    const secret = (JSON.parse(held.body()) as { json: { secret: string } }).json.secret;
    expect(secret).toMatch(/^kbk_/);
    // Leaving drops the page's mutation; the next draft starts fresh.
    await page.getByRole("link", { name: "Cancel", exact: true }).click();
    await expect(page).toHaveURL(/\/en-US\/settings\/api-keys$/);
    await page.getByRole("button", { name: "Create API key", exact: true }).click();
    const name = `New key draft ${randomUUID()}`;
    await page.getByRole("textbox", { name: "Key name", exact: true }).fill(name);
    await page.setViewportSize({ width: 1280, height: 500 });
    const scrolled = await scrollMainDown(page);
    expect(scrolled).toBeGreaterThan(0);
    const delivered = page.waitForResponse((r) => r.url().endsWith("/rpc/apiKeys/create"));
    held.release();
    await delivered;
    await settled(page);
    // The abandoned mint's success does not touch the page that is open now.
    expect(await mainScrollTop(page)).toBe(scrolled);
    await expect.poll(async () => (await caches(page)).includes(secret)).toBe(false);
    await expect(page.getByRole("textbox", { name: "Key name", exact: true })).toHaveValue(name);
    await expect(page.getByText(secret, { exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Copy API key" })).toHaveCount(0);
  } finally {
    held.release();
  }
});

test("API key page: problems show next to their section, then the secret once; Done clears it", async ({
  page,
}) => {
  await page.goto(`${fx.origin}/en-US/settings/api-keys/new`);
  await keyButton(page).click();
  // The empty name is focused and named under the field; the missing KB under the KB list.
  await expect(page.getByRole("textbox", { name: "Key name", exact: true })).toBeFocused();
  await expect(page.getByText("This field is required.", { exact: true })).toBeVisible();
  await expect(page.getByText("Choose at least one knowledge base.").first()).toBeVisible();
  const name = `Key ${randomUUID()}`;
  await page.getByRole("textbox", { name: "Key name", exact: true }).fill(name);
  await page.getByRole("radio", { name: "All knowledge bases I can access", exact: true }).check();
  await expect(page.getByTestId("create-note")).toHaveText(
    "Reach: all knowledge bases you can access · Permissions: Read · May only list and read knowledge base details · Expires in 365 days",
  );
  await keyButton(page).click();
  await expect(page.getByRole("heading", { name: "Your new API key" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Copy API key" })).toBeVisible();
  const reveal = page.locator("[data-secret-reveal]");
  const value = reveal.locator('[data-slot="copy-field-value"]');
  await expect(value).toHaveText("••••••••");
  await reveal.getByRole("button", { name: "Show API key", exact: true }).click();
  await expect(value).toHaveText(/^kbk_/);
  const secret = (await value.textContent()) ?? "";
  await reveal.getByRole("button", { name: "Hide API key", exact: true }).click();
  await expect(value).toHaveText("••••••••");
  await page.getByRole("link", { name: "Done", exact: true }).click();
  await expect(page).toHaveURL(/\/en-US\/settings\/api-keys$/);
  await expect(page.getByText(name, { exact: true })).toBeVisible();
  await expect.poll(async () => (await caches(page)).includes(secret)).toBe(false);
});

test("offline, the API key page sends nothing and says so; back online the same draft creates it", async ({
  page,
}) => {
  const name = `Offline key ${randomUUID()}`;
  await openKeyPage(page, name);
  let sent = 0;
  page.on("request", (request) => {
    if (request.url().endsWith("/rpc/apiKeys/create")) sent += 1;
  });
  await page.context().setOffline(true);
  try {
    await keyButton(page).click();
    // In the sticky action bar, where Create was pressed, however far the page scrolled.
    const alert = page.locator('[data-slot="form-action-bar"]').getByRole("alert");
    await expect(alert).toContainText("You're offline");
    await expect(alert).toBeInViewport();
    await expect(page.getByText(/could(n't| not) confirm/)).toHaveCount(0);
    await expect(keyButton(page)).toBeEnabled();
    expect(sent).toBe(0);
  } finally {
    await page.context().setOffline(false);
  }
  await keyButton(page).click();
  await expect(page.getByRole("heading", { name: "Your new API key" })).toBeVisible();
  expect(sent).toBe(1);
});
