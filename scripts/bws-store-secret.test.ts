import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// scripts/bws-store-secret.sh stores one secret in Bitwarden Secrets Manager (argus#21, Refs #377).
// The write goes through the Python SDK (bitwarden-sdk), never through `bws secret create|edit`,
// whose value is a positional argument visible in the process list. Every case runs the real script
// against two stubs in a throwaway directory:
//   - a `bws` on PATH that answers `secret list` only, and logs its argv (it must never be asked to write);
//   - a `bitwarden_sdk` package on PYTHONPATH that records each call to $STUB_STORE and logs its argv.
// The real Secrets Manager is never called.

const root = fileURLToPath(new URL("..", import.meta.url));
const script = join(root, "scripts", "bws-store-secret.sh");

const SECRET = "sUp3r-s3cret-VALUE-9f8e7d";
// The SDK takes UUIDs for the organization and project ids. They are made at run time, so no
// UUID-shaped literal is committed (the scrub scan reads those as Cloudflare ids).
const PROJECT = randomUUID();
const OTHER_PROJECT = randomUUID();
const ORGANIZATION = randomUUID();

const stubBws = `#!/usr/bin/env bash
set -euo pipefail
echo "bws $*" >> "$STUB_LOG"
if [ "$1" = secret ] && [ "$2" = list ]; then
  cat "$STUB_STORE"
  exit 0
fi
echo "stub bws: only 'secret list' is allowed" >&2
exit 64
`;

const stubSdk = `import json, os, sys

STORE = os.environ["STUB_STORE"]
LOG = os.environ["STUB_LOG"]


def _log(line):
    with open(LOG, "a", encoding="utf-8") as handle:
        handle.write(line + "\\n")


def _rows():
    with open(STORE, encoding="utf-8") as handle:
        return json.load(handle)


def _save(rows):
    with open(STORE, "w", encoding="utf-8") as handle:
        json.dump(rows, handle)


class DeviceType:
    SDK = "SDK"


def client_settings_from_dict(settings):
    return settings


class _Auth:
    def login_access_token(self, access_token, state_file=None):
        _log("sdk login " + json.dumps({"token_present": bool(access_token)}))


class _Secrets:
    def create(self, organization_id, key, value, note, project_ids):
        _log("sdk create " + json.dumps({"argv": sys.argv, "key": key}))
        if os.environ.get("STUB_FAIL_WRITE"):
            raise RuntimeError("stub: write refused")
        rows = _rows()
        rows.append({"id": "new-" + key, "key": key, "value": value, "note": note,
                     "projectId": str(project_ids[0]), "organizationId": str(organization_id)})
        _save(rows)
        return {"id": "new-" + key}

    def update(self, organization_id, secret_id, key, value, note, project_ids):
        _log("sdk update " + json.dumps({"argv": sys.argv, "id": secret_id}))
        if os.environ.get("STUB_FAIL_WRITE"):
            raise RuntimeError("stub: write refused")
        rows = _rows()
        for row in rows:
            if row["id"] == secret_id:
                row.update({"value": value, "note": note, "key": key})
        _save(rows)
        return {"id": secret_id}


class BitwardenClient:
    def __init__(self, settings, *rest):
        self._settings = settings

    def auth(self):
        return _Auth()

    def secrets(self):
        return _Secrets()
`;

type Row = { id: string; key: string; value: string; projectId: string; organizationId: string; note?: string };

let dir: string;
let home: string;
let storeFile: string;
let logFile: string;
let sdkDir: string;

const writeStore = (rows: Row[]) => writeFileSync(storeFile, JSON.stringify(rows));
const readStore = (): Row[] => JSON.parse(readFileSync(storeFile, "utf8"));
const readLog = () => readFileSync(logFile, "utf8");

const baseEnv = (): Record<string, string> => ({
  BWS_SECRET_KEY: "example-token",
  BWS_PROJECT_ID: PROJECT,
  BWS_ORGANIZATION_ID: ORGANIZATION,
});

function run(args: string[], env: Record<string, string | undefined>, input = `${SECRET}\n`) {
  const merged: Record<string, string> = {
    HOME: home,
    USER: "tester",
    PATH: `${join(dir, "bin")}:${process.env.PATH ?? "/usr/bin:/bin"}`,
    PYTHONPATH: sdkDir,
    STUB_STORE: storeFile,
    STUB_LOG: logFile,
  };
  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined) merged[name] = value;
  }
  return spawnSync("bash", [script, ...args], { encoding: "utf8", env: merged, input });
}

const output = (result: ReturnType<typeof run>) => `${result.stdout}\n${result.stderr}`;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bws-store-secret-"));
  home = join(dir, "home");
  sdkDir = join(dir, "sdk");
  mkdirSync(join(dir, "bin"), { recursive: true });
  mkdirSync(join(sdkDir, "bitwarden_sdk"), { recursive: true });
  mkdirSync(home, { recursive: true });
  storeFile = join(dir, "store.json");
  logFile = join(dir, "calls.log");
  writeFileSync(logFile, "");
  writeStore([]);
  const stub = join(dir, "bin", "bws");
  writeFileSync(stub, stubBws);
  chmodSync(stub, 0o755);
  writeFileSync(join(sdkDir, "bitwarden_sdk", "__init__.py"), stubSdk);
  writeFileSync(join(home, ".bws_token"), "BWS_ACCESS_TOKEN=stub-access-token\n");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("scripts/bws-store-secret.sh", () => {
  it("parses as bash", () => {
    expect(spawnSync("bash", ["-n", script]).status).toBe(0);
  });

  it("creates the secret in BWS_PROJECT_ID through the SDK and confirms it", () => {
    const result = run([], baseEnv());
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Stored: example-token");
    expect(readStore()).toEqual([
      expect.objectContaining({ key: "example-token", value: SECRET, projectId: PROJECT, organizationId: ORGANIZATION }),
    ]);
    expect(readLog()).toContain("sdk create");
  });

  it("creates the secret in the project of BWS_SIBLING_KEY", () => {
    writeStore([{ id: "s1", key: "sibling-token", value: "x", projectId: OTHER_PROJECT, organizationId: ORGANIZATION }]);
    const result = run([], { BWS_SECRET_KEY: "example-token", BWS_SIBLING_KEY: "sibling-token" });
    expect(result.status).toBe(0);
    expect(readStore().find((row) => row.key === "example-token")?.projectId).toBe(OTHER_PROJECT);
  });

  it("exits 1 when BWS_SIBLING_KEY names no existing secret, and writes nothing", () => {
    const result = run([], { BWS_SECRET_KEY: "example-token", BWS_SIBLING_KEY: "no-such-key" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("no-such-key");
    expect(readLog()).not.toContain("sdk create");
  });

  it("replaces the value of an existing key with an SDK update, never creating a second one", () => {
    writeStore([{ id: "s1", key: "example-token", value: "old-value", projectId: PROJECT, organizationId: ORGANIZATION, note: "old note" }]);
    const result = run([], baseEnv());
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("replacing");
    const rows = readStore();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: "s1", value: SECRET });
    expect(readLog()).toContain("sdk update");
    expect(readLog()).not.toContain("sdk create");
  });

  it("keeps the existing note when no note is given", () => {
    writeStore([{ id: "s1", key: "example-token", value: "old-value", projectId: PROJECT, organizationId: ORGANIZATION, note: "old note" }]);
    run([], baseEnv());
    expect(readStore()[0]?.note).toBe("old note");
  });

  it("matches an existing key only inside the project it stores into", () => {
    writeStore([{ id: "s9", key: "example-token", value: "elsewhere", projectId: OTHER_PROJECT, organizationId: ORGANIZATION }]);
    const result = run([], baseEnv());
    expect(result.status).toBe(0);
    const rows = readStore();
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.id === "s9")?.value).toBe("elsewhere");
  });

  it("never asks bws to write: every bws call is `secret list`", () => {
    run([], baseEnv());
    const bwsCalls = readLog().split("\n").filter((line) => line.startsWith("bws "));
    expect(bwsCalls.length).toBeGreaterThan(0);
    expect(bwsCalls.every((line) => line.startsWith("bws secret list"))).toBe(true);
  });

  it("takes the organization from the secret list when BWS_ORGANIZATION_ID is not set", () => {
    writeStore([{ id: "s1", key: "sibling-token", value: "x", projectId: OTHER_PROJECT, organizationId: ORGANIZATION }]);
    const { BWS_ORGANIZATION_ID: _unused, ...envWithoutOrganization } = baseEnv();
    const result = run([], { ...envWithoutOrganization, BWS_PROJECT_ID: OTHER_PROJECT });
    expect(result.status).toBe(0);
    expect(readStore().find((row) => row.key === "example-token")?.organizationId).toBe(ORGANIZATION);
  });

  it("exits 1 with a clear message when no organization can be found", () => {
    const { BWS_ORGANIZATION_ID: _unused, ...envWithoutOrganization } = baseEnv();
    const result = run([], envWithoutOrganization);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("BWS_ORGANIZATION_ID");
    expect(readLog()).not.toContain("sdk create");
  });

  it.each([
    ["BWS_SECRET_KEY", { BWS_PROJECT_ID: PROJECT }],
    ["BWS_PROJECT_ID", { BWS_SECRET_KEY: "example-token" }],
  ])("refuses to run with %s missing, before prompting or calling bws or the SDK", (name, env) => {
    const result = run([], env);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain(name);
    expect(readLog()).toBe("");
  });

  it("refuses a malformed SECRET_EXPIRES", () => {
    const result = run([], { ...baseEnv(), SECRET_EXPIRES: "next tuesday" });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("SECRET_EXPIRES");
    expect(readLog()).toBe("");
  });

  it("exits 1 and stores nothing for an empty paste", () => {
    const result = run([], baseEnv(), "\n");
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("Nothing pasted, nothing stored.");
    expect(readLog()).not.toContain("sdk create");
    expect(readStore()).toEqual([]);
  });

  it("warns on a wrong SECRET_PREFIX but still stores, and does not echo the value", () => {
    const result = run([], { ...baseEnv(), SECRET_PREFIX: "github_pat_" });
    expect(result.status).toBe(0);
    expect(output(result)).toContain("does not start with github_pat_");
    expect(readStore()).toHaveLength(1);
  });

  it("says the prefix is fine when it matches", () => {
    const result = run([], { ...baseEnv(), SECRET_PREFIX: "github_pat_" }, "github_pat_abc123\n");
    expect(result.status).toBe(0);
    expect(output(result)).toContain("prefix OK");
    expect(output(result)).not.toContain("does not start with");
  });

  it("keeps the value out of every process argv: bws and the SDK, on create and on update", () => {
    run([], baseEnv());
    writeStore([{ id: "s1", key: "example-token", value: "old-value", projectId: PROJECT, organizationId: ORGANIZATION }]);
    run([], baseEnv());
    expect(readLog()).toContain("sdk create");
    expect(readLog()).toContain("sdk update");
    expect(readLog()).not.toContain(SECRET);
  });

  it("never prints the value to stdout or stderr: success, replace, empty, wrong prefix, failed write, dry run", () => {
    const outputs: string[] = [];
    outputs.push(output(run([], baseEnv())));
    outputs.push(output(run([], baseEnv())));
    outputs.push(output(run([], { ...baseEnv(), SECRET_PREFIX: "github_pat_" })));
    outputs.push(output(run([], { ...baseEnv(), STUB_FAIL_WRITE: "1" })));
    outputs.push(output(run(["--dry-run"], baseEnv())));
    for (const text of outputs) expect(text).not.toContain(SECRET);
  });

  it("builds the note from SECRET_NOTE and SECRET_EXPIRES, ending `Expires <date>`", () => {
    run([], { ...baseEnv(), SECRET_NOTE: "deanjstone-hl JIT token", SECRET_EXPIRES: "2027-10-31" });
    expect(readStore()[0]?.note).toBe("deanjstone-hl JIT token Expires 2027-10-31");
  });

  it("makes the note `Expires <date>` when only SECRET_EXPIRES is set", () => {
    run([], { ...baseEnv(), SECRET_EXPIRES: "2027-10-31" });
    expect(readStore()[0]?.note).toBe("Expires 2027-10-31");
  });

  it("stores SECRET_NOTE as given when there is no expiry", () => {
    run([], { ...baseEnv(), SECRET_NOTE: "just a note" });
    expect(readStore()[0]?.note).toBe("just a note");
  });

  it("defaults SECRET_EXPIRES to 12 months out for a github_pat_ token", () => {
    const expected = spawnSync("date", ["-d", "+12 months", "+%F"], { encoding: "utf8" }).stdout.trim();
    run([], { ...baseEnv(), SECRET_PREFIX: "github_pat_", SECRET_NOTE: "fine-grained" }, "github_pat_abc123\n");
    expect(readStore()[0]?.note).toBe(`fine-grained Expires ${expected}`);
  });

  it("lets an explicit SECRET_EXPIRES override the github_pat_ default", () => {
    run([], { ...baseEnv(), SECRET_PREFIX: "github_pat_", SECRET_EXPIRES: "2027-01-02" }, "github_pat_abc123\n");
    expect(readStore()[0]?.note).toBe("Expires 2027-01-02");
  });

  it("exits 1 with Store FAILED when the SDK refuses the write", () => {
    const result = run([], { ...baseEnv(), STUB_FAIL_WRITE: "1" });
    expect(result.status).toBe(1);
    expect(output(result)).toContain("Store FAILED");
    expect(readStore()).toEqual([]);
  });

  it("--dry-run says what it would do without prompting, writing or calling the SDK", () => {
    writeStore([{ id: "s1", key: "example-token", value: "old-value", projectId: PROJECT, organizationId: ORGANIZATION }]);
    const result = run(["--dry-run"], baseEnv(), "");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("dry-run");
    expect(result.stdout).toContain("replace");
    expect(readLog()).not.toContain("sdk ");
    expect(readStore()[0]?.value).toBe("old-value");
  });

  it("--dry-run says create when the key is absent", () => {
    const result = run(["--dry-run"], baseEnv(), "");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("create");
    expect(readStore()).toEqual([]);
  });

  it("--dry-run still refuses a missing required variable", () => {
    expect(run(["--dry-run"], { BWS_PROJECT_ID: PROJECT }).status).toBe(2);
  });

  it("reads the token from BWS_TOKEN_FILE and fails naming the file when it is missing", () => {
    const missing = join(dir, "no-such-token-file");
    const result = run([], { ...baseEnv(), BWS_TOKEN_FILE: missing });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(missing);
    expect(readLog()).toBe("");
  });

  it("exits 1 when bws is not on PATH", () => {
    const result = spawnSync("/bin/bash", [script], {
      encoding: "utf8",
      input: `${SECRET}\n`,
      env: { HOME: home, PATH: "/nonexistent", ...baseEnv() },
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("bws");
  });

  it("exits 1 when the SDK module is not importable, naming the interpreter, not the value", () => {
    const result = run([], { ...baseEnv(), PYTHONPATH: join(dir, "no-sdk-here"), BWS_SDK_PYTHON: "python3" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("bitwarden-sdk");
    expect(output(result)).not.toContain(SECRET);
  });

  it.each([["--live"], ["--dry-run", "extra"], ["x"]])("exits 2 on arguments %j", (...args) => {
    const result = run(args, baseEnv());
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("usage:");
  });
});
