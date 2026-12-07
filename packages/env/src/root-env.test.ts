import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadRootDotenv } from "./root-env.js";

describe("loadRootDotenv — VITE_APP_NAME propagation", () => {
  let tmpRoot: string;
  let savedAppName: string | undefined;
  let savedDevPort: string | undefined;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "kb-root-env-"));
    fs.mkdirSync(path.join(tmpRoot, "apps", "web"), { recursive: true });
    savedAppName = process.env.VITE_APP_NAME;
    savedDevPort = process.env.VITE_DEV_PORT;
    delete process.env.VITE_APP_NAME;
    delete process.env.VITE_DEV_PORT;
  });

  afterEach(() => {
    if (savedAppName === undefined) delete process.env.VITE_APP_NAME;
    else process.env.VITE_APP_NAME = savedAppName;
    if (savedDevPort === undefined) delete process.env.VITE_DEV_PORT;
    else process.env.VITE_DEV_PORT = savedDevPort;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("loads VITE_APP_NAME from apps/web/.env when unset, without leaking other VITE_* vars", () => {
    fs.writeFileSync(
      path.join(tmpRoot, "apps", "web", ".env"),
      "VITE_APP_NAME=Acme Docs\nVITE_DEV_PORT=4001\n",
      "utf8",
    );

    loadRootDotenv({ root: tmpRoot, mode: "development" });

    expect(process.env.VITE_APP_NAME).toBe("Acme Docs");
    expect(process.env.VITE_DEV_PORT).toBeUndefined();
  });

  it("follows Vite's file precedence (.env < .env.local < .env.<mode> < .env.<mode>.local)", () => {
    const webDir = path.join(tmpRoot, "apps", "web");
    fs.writeFileSync(path.join(webDir, ".env"), "VITE_APP_NAME=Base\n", "utf8");
    fs.writeFileSync(path.join(webDir, ".env.local"), "VITE_APP_NAME=Local\n", "utf8");

    loadRootDotenv({ root: tmpRoot, mode: "development" });
    expect(process.env.VITE_APP_NAME).toBe("Local");

    delete process.env.VITE_APP_NAME;
    fs.writeFileSync(path.join(webDir, ".env.production"), "VITE_APP_NAME=Production\n", "utf8");
    loadRootDotenv({ root: tmpRoot, mode: "production" });
    expect(process.env.VITE_APP_NAME).toBe("Production");

    delete process.env.VITE_APP_NAME;
    fs.writeFileSync(
      path.join(webDir, ".env.production.local"),
      "VITE_APP_NAME=Prod Local\n",
      "utf8",
    );
    loadRootDotenv({ root: tmpRoot, mode: "production" });
    expect(process.env.VITE_APP_NAME).toBe("Prod Local");

    // Matching Vite: .env.local applies in every mode including test.
    delete process.env.VITE_APP_NAME;
    loadRootDotenv({ root: tmpRoot, mode: "test" });
    expect(process.env.VITE_APP_NAME).toBe("Local");
  });

  it("expands cross-file env references for VITE_APP_NAME without leaking referenced vars", () => {
    const webDir = path.join(tmpRoot, "apps", "web");
    fs.writeFileSync(
      path.join(webDir, ".env"),
      `BRAND=BaseOrg\nVITE_APP_NAME=\${BRAND} Docs\n`,
      "utf8",
    );
    fs.writeFileSync(path.join(webDir, ".env.local"), "BRAND=Acme\n", "utf8");

    loadRootDotenv({ root: tmpRoot, mode: "development" });

    expect(process.env.VITE_APP_NAME).toBe("Acme Docs");
    expect(process.env.BRAND).toBeUndefined();
  });

  it("expands nested default expressions for both selected-value and fallback branches", () => {
    const webDir = path.join(tmpRoot, "apps", "web");
    fs.writeFileSync(
      path.join(webDir, ".env"),
      `BRAND=Acme\nVITE_APP_NAME=\${BRAND:-\${FALLBACK:-Default}} Docs\n`,
      "utf8",
    );

    loadRootDotenv({ root: tmpRoot, mode: "development" });
    expect(process.env.VITE_APP_NAME).toBe("Acme Docs");

    delete process.env.VITE_APP_NAME;
    fs.writeFileSync(path.join(webDir, ".env.local"), "BRAND=\nFALLBACK=Backup\n", "utf8");
    loadRootDotenv({ root: tmpRoot, mode: "development" });
    expect(process.env.VITE_APP_NAME).toBe("Backup Docs");

    delete process.env.VITE_APP_NAME;
    fs.writeFileSync(path.join(webDir, ".env.local"), "BRAND=\nFALLBACK=\n", "utf8");
    loadRootDotenv({ root: tmpRoot, mode: "development" });
    expect(process.env.VITE_APP_NAME).toBe("Default Docs");
  });

  it("lets Vite opt out via includeWebAppName: false so process.env never shadows web .env* files", () => {
    const webDir = path.join(tmpRoot, "apps", "web");
    fs.writeFileSync(path.join(webDir, ".env"), "VITE_APP_NAME=Base\n", "utf8");
    fs.writeFileSync(path.join(webDir, ".env.local"), "VITE_APP_NAME=Local\n", "utf8");
    fs.writeFileSync(path.join(webDir, ".env.production"), "VITE_APP_NAME=Production\n", "utf8");

    loadRootDotenv({ root: tmpRoot, includeWebAppName: false, mode: "production" });

    expect(process.env.VITE_APP_NAME).toBeUndefined();
  });

  it("prefers repo-root .env over apps/web/.env*", () => {
    fs.writeFileSync(path.join(tmpRoot, ".env"), "VITE_APP_NAME=Root Name\n", "utf8");
    fs.writeFileSync(
      path.join(tmpRoot, "apps", "web", ".env.local"),
      "VITE_APP_NAME=Web Local\n",
      "utf8",
    );

    loadRootDotenv({ root: tmpRoot, mode: "development" });

    expect(process.env.VITE_APP_NAME).toBe("Root Name");
  });

  it("prefers pre-existing process.env over both .env files", () => {
    process.env.VITE_APP_NAME = "Injected Name";
    fs.writeFileSync(path.join(tmpRoot, ".env"), "VITE_APP_NAME=Root Name\n", "utf8");
    fs.writeFileSync(
      path.join(tmpRoot, "apps", "web", ".env.local"),
      "VITE_APP_NAME=Web Local\n",
      "utf8",
    );

    loadRootDotenv({ root: tmpRoot, mode: "development" });

    expect(process.env.VITE_APP_NAME).toBe("Injected Name");
  });
});
