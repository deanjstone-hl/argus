import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { decideDeploy, parseLockfile, resolvedPackages } from "./deploy-scope.mjs";

// A deploy-push workflow starts on pnpm-lock.yaml too, so a lockfile-only promotion reaches the app
// whose resolved dependencies changed (argus#351). These tests pin the decision and the wiring.

const root = fileURLToPath(new URL("../..", import.meta.url));
const workflows = join(root, ".github", "workflows");

const baseLockfile = `lockfileVersion: '9.0'

importers:

  .:
    dependencies:
      left-pad:
        specifier: 1.0.0
        version: 1.0.0

  apps/agent-engine:
    dependencies:
      hono:
        specifier: ^4.13.26
        version: 4.13.26

  apps/agent-cli:
    dependencies:
      wrap:
        specifier: ^1.0.0
        version: 1.0.0

snapshots:

  hono@4.13.26: {}

  left-pad@1.0.0: {}

  wrap@1.0.0:
    dependencies:
      inner: 2.0.0

  inner@2.0.0: {}
`;

const honoBumped = baseLockfile
  .replace("version: 4.13.26", "version: 4.13.27")
  .replace("hono@4.13.26: {}", "hono@4.13.27: {}");

const innerBumped = baseLockfile.replace("inner: 2.0.0", "inner: 2.0.1").replace("inner@2.0.0: {}", "inner@2.0.1: {}");

const leftPadBumped = baseLockfile.replace("version: 1.0.0\n\n  apps", "version: 1.0.1\n\n  apps").replace("left-pad@1.0.0", "left-pad@1.0.1");

const base = parseLockfile(baseLockfile);

describe("parseLockfile", () => {
  it("reads each importer's direct dependencies and the snapshot edges", () => {
    expect(resolvedPackages(base, "apps/agent-engine")).toEqual(["hono@4.13.26"]);
    expect(resolvedPackages(base, "apps/agent-cli")).toEqual(["inner@2.0.0", "wrap@1.0.0"]);
  });

  it("returns null for an importer the lockfile does not list", () => {
    expect(resolvedPackages(base, "apps/nope")).toBeNull();
  });

  it("reads quoted scoped names and peer suffixes", () => {
    const lock = parseLockfile(`importers:

  apps/x:
    dependencies:
      '@scope/tool':
        specifier: ^1.0.0
        version: 1.0.0(react@18.2.0)

snapshots:

  '@scope/tool@1.0.0(react@18.2.0)':
    dependencies:
      '@scope/dep': 3.0.0
`);
    expect(resolvedPackages(lock, "apps/x")).toEqual([
      "@scope/dep@3.0.0",
      "@scope/tool@1.0.0(react@18.2.0)",
    ]);
  });
});

describe("decideDeploy", () => {
  const app = { importerPath: "apps/agent-engine", prefixes: ["apps/agent-engine/"] };

  it("deploys an app whose lockfile dependency changed, and only that app", () => {
    const decision = decideDeploy({
      ...app,
      changedFiles: ["pnpm-lock.yaml"],
      baseLock: base,
      headLock: parseLockfile(honoBumped),
    });
    expect(decision.deploy).toBe(true);
  });

  it("does not deploy an app when only another app's dependency changed", () => {
    const decision = decideDeploy({
      importerPath: "apps/agent-cli",
      prefixes: ["apps/agent-cli/"],
      changedFiles: ["pnpm-lock.yaml"],
      baseLock: base,
      headLock: parseLockfile(honoBumped),
    });
    expect(decision.deploy).toBe(false);
  });

  it("deploys through a transitive dependency of the app", () => {
    const decision = decideDeploy({
      importerPath: "apps/agent-cli",
      prefixes: ["apps/agent-cli/"],
      changedFiles: ["pnpm-lock.yaml"],
      baseLock: base,
      headLock: parseLockfile(innerBumped),
    });
    expect(decision.deploy).toBe(true);
  });

  it("starts no deploy for a lockfile change that touches no deployed app", () => {
    const decision = decideDeploy({
      ...app,
      changedFiles: ["pnpm-lock.yaml"],
      baseLock: base,
      headLock: parseLockfile(leftPadBumped),
    });
    expect(decision.deploy).toBe(false);
  });

  it("deploys every app when an install input outside the app changed", () => {
    for (const installInput of ["pnpm-workspace.yaml", ".npmrc", "package.json"]) {
      const decision = decideDeploy({
        ...app,
        changedFiles: [installInput],
        baseLock: base,
        headLock: base,
      });
      expect(decision.deploy, installInput).toBe(true);
    }
  });

  it("deploys when the app's own files changed, without a lockfile change", () => {
    const decision = decideDeploy({
      ...app,
      changedFiles: ["apps/agent-engine/src/index.ts"],
      baseLock: base,
      headLock: base,
    });
    expect(decision.deploy).toBe(true);
  });

  it("ignores files outside the app and its install inputs", () => {
    const decision = decideDeploy({
      ...app,
      changedFiles: ["apps/agent-cli/src/index.ts", "docs/readme.md"],
      baseLock: base,
      headLock: base,
    });
    expect(decision.deploy).toBe(false);
  });

  it("deploys when a lockfile on either side cannot be read", () => {
    const decision = decideDeploy({
      ...app,
      changedFiles: ["pnpm-lock.yaml"],
      baseLock: null,
      headLock: base,
    });
    expect(decision.deploy).toBe(true);
  });
});

const wiredWorkflows = [
  { file: "agent-cli-deploy.yml", importer: "apps/agent-cli" },
  { file: "agent-engine-deploy.yml", importer: "apps/agent-engine" },
  { file: "loop-state-mcp-deploy.yml", importer: "apps/loop-state-mcp" },
  { file: "watchtower-deploy-worker.yml", importer: "apps/watchtower" },
  { file: "watchtower-collector-deploy.yml", importer: "apps/watchtower-collector" },
  { file: "watchtower-usage-shim-deploy.yml", importer: "apps/watchtower-usage-shim" },
];

const realLockfile = parseLockfile(readFileSync(join(root, "pnpm-lock.yaml"), "utf8"));

describe("deploy workflows gate on the scope decision", () => {
  it.each(wiredWorkflows)("$file starts on the lockfile and asks the scope job first", ({ file, importer }) => {
    const source = readFileSync(join(workflows, file), "utf8");
    expect(source).toMatch(/\n {6}- "pnpm-lock\.yaml"\n/);
    expect(source).toMatch(/\n {2}scope:\n/);
    expect(source).toContain("runs-on: ubuntu-latest");
    expect(source).toContain(`node scripts/deploy/deploy-scope.mjs --importer ${importer}`);
    expect(source).toMatch(/\n {4}needs: scope\n/);
    expect(source).toMatch(/\n {4}if: .+ && needs\.scope\.outputs\.deploy == 'true'\n/);
  });

  it.each(wiredWorkflows)("$importer is an importer in the real lockfile", ({ importer }) => {
    expect(resolvedPackages(realLockfile, importer)).not.toBeNull();
  });
});
