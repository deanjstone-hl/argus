import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

// scripts/bws-env.sh is how a deploy job reads its values on the host, with no token from
// Actions (argus#325). A stub bws serves a fixed listing; no real Secrets Manager is touched.

const script = fileURLToPath(new URL("bws-env.sh", import.meta.url));
const hasJq = spawnSync("jq", ["--version"]).status === 0;
const scratch: string[] = [];
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const entry = (key: string, value: string) => ({ key, value });

function run(args: string[], listing: { key: string; value: string }[], options: { tokenFile?: string; env?: Record<string, string> } = {}) {
  const home = mkdtempSync(join(tmpdir(), "bws-env-"));
  scratch.push(home);
  writeFileSync(join(home, "list.json"), JSON.stringify(listing));
  writeFileSync(join(home, "bws"), `#!/bin/bash\n[ "\${BWS_ACCESS_TOKEN:-}" = stub-token ] || exit 1\ncat "${home}/list.json"\n`);
  chmodSync(join(home, "bws"), 0o755);
  if (options.tokenFile !== "") writeFileSync(join(home, ".bws_token"), options.tokenFile ?? "BWS_ACCESS_TOKEN=stub-token\n");
  return spawnSync("bash", [script, ...args], {
    encoding: "utf8",
    env: { PATH: `${home}:${process.env.PATH}`, HOME: home, ...options.env },
  });
}

const show = ["--", "bash", "-c", 'echo "a=$A b=${B:-none} token=${BWS_ACCESS_TOKEN:-none}"'];

describe.skipIf(!hasJq)("scripts/bws-env.sh", () => {
  it("gives the command each value under the variable named, and not the access token", () => {
    const result = run(["KEY_A=A", "KEY_B=B", ...show], [entry("KEY_A", "one"), entry("KEY_B", "two")]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe("a=one b=two token=none\n");
  });

  it("reads a token file line that starts with export", () => {
    const result = run(["KEY_A=A", ...show], [entry("KEY_A", "one")], { tokenFile: "export BWS_ACCESS_TOKEN=stub-token\n" });
    expect(result.status, result.stderr).toBe(0);
  });

  it("accepts a key held twice with one value, as a host copy of an actions key is", () => {
    const result = run(["KEY_A=A", ...show], [entry("KEY_A", "one"), entry("KEY_A", "one")]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("a=one ");
  });

  it.each([
    ["missing", [], "no Secrets Manager secret named KEY_A"],
    ["empty", [entry("KEY_A", " ")], "KEY_A is empty"],
    ["held twice with different values", [entry("KEY_A", "one-SECRET"), entry("KEY_A", "two-SECRET")], "KEY_A has more than one value"],
  ])("does not run the command when a key is %s, and names the key only", (_case, listing, message) => {
    const result = run(["KEY_A=A", ...show], listing as { key: string; value: string }[]);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(message);
    expect(result.stderr).not.toContain("SECRET");
  });

  it("fails without a token, naming what is missing", () => {
    const result = run(["KEY_A=A", ...show], [entry("KEY_A", "one")], { tokenFile: "" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("BWS_ACCESS_TOKEN");
  });

  it("masks each value under GitHub Actions before the command runs", () => {
    const result = run(["KEY_A=A", "--", "true"], [entry("KEY_A", "one")], { env: { GITHUB_ACTIONS: "true" } });
    expect(result.stdout).toBe("::add-mask::one\n");
  });

  it("--check prints set or not set for every key, never a value, and exits 1 if one is not set", () => {
    const all = run(["--check", "KEY_A", "KEY_B"], [entry("KEY_A", "one-SECRET"), entry("KEY_B", "two-SECRET")]);
    expect(all.status, all.stderr).toBe(0);
    expect(all.stdout).toBe("KEY_A set\nKEY_B set\n");
    const some = run(["--check", "KEY_A", "KEY_B"], [entry("KEY_B", "two-SECRET")]);
    expect(some.status).toBe(1);
    expect(some.stdout).toBe("KEY_A not set\nKEY_B set\n");
  });
});
