import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { checkWorkflows, code, onKeys } from "./public-safe-rules.ts";

// What keeps this repository safe to publish (argus#1207, map homelab#478). The rules live in
// public-safe-rules.ts, a dependency-free checker any public repository can run on its own
// workflow directory; this file pins them against this repository's workflows and against
// planted breaches, and runs the checker's command line.

const root = fileURLToPath(new URL("..", import.meta.url));
const workflows = join(root, ".github", "workflows");
const haveGitleaks = ["gitleaks", "jq"].every((tool) => spawnSync("sh", ["-c", `command -v ${tool}`]).status === 0);
const rulesScript = join(root, "scripts", "public-safe-rules.ts");

const header = "name: x\n";
const hosted = "jobs:\n  a:\n    runs-on: ubuntu-latest\n";

const scratch: string[] = [];
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function planted(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "public-safe-"));
  scratch.push(dir);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
}

describe("the public-safe command line", () => {
  const runChecker = (...args: string[]) =>
    spawnSync(process.execPath, [rulesScript, ...args], { encoding: "utf8" });

  it("passes a clean workflow directory with exit 0", () => {
    const dir = planted({ "ok.yml": `${header}on:\n  push:\n    branches: [main]\n${hosted}` });
    const result = runChecker(dir);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("public-safe: pass (1 workflows)");
  });

  it("fails a breaching workflow with exit 1, printing the file and the rule", () => {
    const dir = planted({ "bad.yml": `${header}on:\n  pull_request_target:\n${hosted}` });
    const result = runChecker(dir);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("bad.yml: pull_request_target");
    expect(result.stdout).toContain("public-safe: fail (1 findings)");
  });

  it("exits 2 when the directory does not exist", () => {
    const result = runChecker(join(root, "no-such-workflows-dir"));
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("no such directory");
  });

  it("exits 2 on an unknown option", () => {
    const result = runChecker("--unknown-flag");
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("unknown option");
  });

  it("refuses BWS_ACCESS_TOKEN under --no-bws-token while passing it without the flag", () => {
    const pin = "bitwarden/sm-action@1238aae8fc64b212641190a9227c8a734ab1a793 # v3.0.1";
    const smWorkflow = `${header}on:\n  push:\n    branches: [deploy]\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - name: Read\n        uses: ${pin}\n        with:\n          access_token: \${{ secrets.BWS_ACCESS_TOKEN }}\n          secrets: |\n            00000000-0000-4000-8000-000000000001 > X\n`;
    const dir = planted({ "deploy.yml": smWorkflow });

    const relaxed = runChecker(dir);
    expect(relaxed.status, relaxed.stdout + relaxed.stderr).toBe(0);
    expect(relaxed.stdout).toContain("public-safe: pass (1 workflows)");

    for (const args of [
      ["--no-bws-token", dir],
      [dir, "--no-bws-token"],
    ]) {
      const strict = runChecker(...args);
      expect(strict.status, strict.stdout + strict.stderr).toBe(1);
      expect(strict.stdout).toContain("deploy.yml:");
      expect(strict.stdout).toContain("BWS_ACCESS_TOKEN");
      expect(strict.stdout).toContain("public-safe: fail (1 findings)");
    }
  });

  it("passes clean and allowed self-hosted workflows under --no-bws-token", () => {
    const selfHostedDeploy = `${header}on:\n  push:\n    branches: [deploy]\n  workflow_dispatch:\njobs:\n  a:\n    if: github.ref == 'refs/heads/deploy'\n    runs-on: [self-hosted, homelab, deploy]\n`;
    const dir = planted({
      "ci.yml": `${header}on:\n  push:\n    branches: [main]\n${hosted}`,
      "deploy.yml": selfHostedDeploy,
    });
    const result = runChecker("--no-bws-token", dir);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("public-safe: pass (2 workflows)");
  });

  it("checks this repository's workflows by default", () => {
    const result = runChecker();
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toMatch(/^public-safe: pass \(\d+ workflows\)$/m);
  });
});

describe("the workflows in this repository", () => {
  it("are there to check", () => {
    expect(readdirSync(workflows).filter((file) => file.endsWith(".yml")).length).toBeGreaterThan(0);
  });

  it("pass the public-repository rules", () => {
    expect(checkWorkflows(workflows, { forbidBwsToken: true })).toEqual([]);
  });

  it("start nothing from a pull request except hosted, secret-free jobs", () => {
    const started = readdirSync(workflows)
      .filter((file) => file.endsWith(".yml"))
      .filter((file) => onKeys(readFileSync(join(workflows, file), "utf8")).includes("pull_request"));
    expect(started).toEqual(expect.arrayContaining(["ci.yml", "deploy-dry-run.yml", "readme-guard.yml"]));
    for (const file of started) {
      expect(code(readFileSync(join(workflows, file), "utf8")), file).not.toMatch(/self-hosted/);
    }
  });

  it("keep every host job in a workflow named for a deploy", () => {
    const hostWorkflows = readdirSync(workflows)
      .filter((file) => file.endsWith(".yml"))
      .filter((file) => /self-hosted/.test(code(readFileSync(join(workflows, file), "utf8"))));
    expect(hostWorkflows.length).toBeGreaterThan(0);
    for (const file of hostWorkflows) expect(file, file).toMatch(/deploy(-worker)?\.yml$/);
  });

  it("pin the gitleaks release the scan job installs by its published sha256, not a placeholder", () => {
    // gitleaks 8.30.1 linux_x64, from gitleaks_8.30.1_checksums.txt. A scrub once replaced it
    // with a placeholder and broke CI (argus#1207).
    const ci = readFileSync(join(workflows, "ci.yml"), "utf8");
    expect(ci).toContain("GITLEAKS_VERSION: 8.30.1");
    expect(ci).toContain("GITLEAKS_SHA256: 551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb");
  });

  it("have no use of the host-pnpm action: nothing here runs on a runner that needs it", () => {
    for (const file of readdirSync(workflows).filter((name) => name.endsWith(".yml"))) {
      expect(code(readFileSync(join(workflows, file), "utf8")), file).not.toContain("actions/host-pnpm");
    }
  });
});

describe("the workflow checker itself: each rule fails on a planted breach", () => {
  it("rejects pull_request_target", () => {
    const dir = planted({ "bad.yml": `${header}on:\n  pull_request_target:\n${hosted}` });
    expect(checkWorkflows(dir).join("\n")).toContain("pull_request_target");
  });

  it("checks .yaml workflow files as well as .yml", () => {
    const dir = planted({ "bad.yaml": `${header}on:\n  pull_request_target:\n${hosted}` });
    expect(checkWorkflows(dir).join("\n")).toContain("bad.yaml: pull_request_target");
  });

  it("counts .yaml workflows in the command-line pass line", () => {
    const dir = planted({ "ok.yaml": `${header}on:\n  push:\n    branches: [main]\n${hosted}` });
    const result = spawnSync(process.execPath, [rulesScript, dir], { encoding: "utf8" });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("public-safe: pass (1 workflows)");
  });

  it("rejects a self-hosted job in a workflow a pull request also starts", () => {
    const text = `${header}on:\n  pull_request:\n  push:\n    branches: [deploy]\npermissions:\n  contents: read\njobs:\n  a:\n    if: github.ref == 'refs/heads/deploy'\n    runs-on: [self-hosted, homelab, deploy]\n`;
    expect(checkWorkflows(planted({ "bad.yml": text })).join("\n")).toContain("self-hosted job");
  });

  it("rejects a self-hosted job that a push to main starts", () => {
    const text = `${header}on:\n  push:\n    branches: [main]\njobs:\n  a:\n    if: github.ref == 'refs/heads/deploy'\n    runs-on: [self-hosted, homelab, deploy]\n`;
    expect(checkWorkflows(planted({ "bad.yml": text }))).not.toEqual([]);
  });

  it("rejects a self-hosted job that does not refuse a ref other than deploy", () => {
    const text = `${header}on:\n  push:\n    branches: [deploy]\n  workflow_dispatch:\njobs:\n  a:\n    runs-on: [self-hosted, wsl2-deploy]\n`;
    expect(checkWorkflows(planted({ "bad.yml": text })).join("\n")).toContain("does not refuse");
  });

  it("accepts the DEPLOY_HOST runner expression in a deploy-only workflow that refuses other refs", () => {
    const expression = "${{ vars.DEPLOY_HOST == 'laptop' && fromJSON('[\"self-hosted\",\"laptop-deploy\"]') || fromJSON('[\"self-hosted\",\"wsl2-deploy\"]') }}";
    const text = `${header}on:\n  push:\n    branches: [deploy]\n  workflow_dispatch:\njobs:\n  a:\n    if: github.ref == 'refs/heads/deploy'\n    runs-on: ${expression}\n`;
    expect(checkWorkflows(planted({ "ok.yml": text }))).toEqual([]);
  });

  it("rejects a DEPLOY_HOST-style expression that names another runner or skips the ref refusal", () => {
    const other = "${{ vars.DEPLOY_HOST == 'laptop' && fromJSON('[\"self-hosted\",\"homelab\"]') || fromJSON('[\"self-hosted\",\"wsl2-deploy\"]') }}";
    const otherText = `${header}on:\n  push:\n    branches: [deploy]\njobs:\n  a:\n    if: github.ref == 'refs/heads/deploy'\n    runs-on: ${other}\n`;
    expect(checkWorkflows(planted({ "bad.yml": otherText })).join("\n")).toContain("runs-on");
    const expression = "${{ vars.DEPLOY_HOST == 'laptop' && fromJSON('[\"self-hosted\",\"laptop-deploy\"]') || fromJSON('[\"self-hosted\",\"wsl2-deploy\"]') }}";
    const unrefused = `${header}on:\n  push:\n    branches: [deploy]\njobs:\n  a:\n    runs-on: ${expression}\n`;
    expect(checkWorkflows(planted({ "bad.yml": unrefused })).join("\n")).toContain("does not refuse");
  });

  it("accepts a self-hosted deploy job that only a push to deploy or a dispatch starts", () => {
    const text = `${header}on:\n  push:\n    branches: [deploy]\n  workflow_dispatch:\njobs:\n  a:\n    if: github.ref == 'refs/heads/deploy'\n    runs-on: [self-hosted, homelab, deploy]\n`;
    expect(checkWorkflows(planted({ "ok.yml": text }))).toEqual([]);
  });

  it("rejects any other runner, the CI_RUNS_ON variable and runner.environment", () => {
    const other = `${header}on:\n  push:\n    branches: [main]\njobs:\n  a:\n    runs-on: windows-latest\n`;
    expect(checkWorkflows(planted({ "bad.yml": other }))).not.toEqual([]);
    const variable = `${header}on:\n  push:\n    branches: [main]\njobs:\n  a:\n    runs-on: \${{ fromJSON(vars.CI_RUNS_ON || '"ubuntu-latest"') }}\n`;
    expect(checkWorkflows(planted({ "bad.yml": variable }))).not.toEqual([]);
  });

  it("rejects a secret in a pull-request workflow and a missing read-only token", () => {
    const secret = `${header}on:\n  pull_request:\npermissions:\n  contents: read\njobs:\n  a:\n    runs-on: ubuntu-latest\n    env:\n      T: \${{ secrets.SOME_TOKEN }}\n`;
    expect(checkWorkflows(planted({ "bad.yml": secret })).join("\n")).toContain("reads a secret");
    const noPermissions = `${header}on:\n  pull_request:\n${hosted}`;
    expect(checkWorkflows(planted({ "bad.yml": noPermissions })).join("\n")).toContain("permissions");
  });

  it("rejects an action from a repository of the owner", () => {
    const uses = `${header}on:\n  push:\n    branches: [main]\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: deanjstone/argus/.github/actions/x@v1\n`;
    expect(checkWorkflows(planted({ "bad.yml": uses }))).not.toEqual([]);
  });

  describe("the Secrets Manager token (argus#59)", () => {
    const pin = "bitwarden/sm-action@1238aae8fc64b212641190a9227c8a734ab1a793 # v3.0.1";
    const smStep = (uses: string, tokenLine = "access_token: ${{ secrets.BWS_ACCESS_TOKEN }}") =>
      `${header}on:\n  push:\n    branches: [deploy]\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - name: Read\n        uses: ${uses}\n        with:\n          ${tokenLine}\n          secrets: |\n            00000000-0000-4000-8000-000000000001 > X\n`;

    it("accepts it as the access_token of a bitwarden/sm-action step pinned by a full commit SHA", () => {
      expect(checkWorkflows(planted({ "ok.yml": smStep(pin) }))).toEqual([]);
    });

    it("rejects it in an env block, in a run step, or on an sm-action that is not pinned by a SHA", () => {
      const env = `${header}on:\n  push:\n    branches: [main]\njobs:\n  a:\n    runs-on: ubuntu-latest\n    env:\n      T: \${{ secrets.BWS_ACCESS_TOKEN }}\n`;
      expect(checkWorkflows(planted({ "bad.yml": env })).join("\n")).toContain("BWS_ACCESS_TOKEN");
      const tag = smStep("bitwarden/sm-action@v3");
      expect(checkWorkflows(planted({ "bad.yml": tag })).join("\n")).toContain("BWS_ACCESS_TOKEN");
      const other = smStep("some/other-action@1238aae8fc64b212641190a9227c8a734ab1a793");
      expect(checkWorkflows(planted({ "bad.yml": other })).join("\n")).toContain("BWS_ACCESS_TOKEN");
      const renamed = smStep(pin, "other_input: ${{ secrets.BWS_ACCESS_TOKEN }}");
      expect(checkWorkflows(planted({ "bad.yml": renamed })).join("\n")).toContain("BWS_ACCESS_TOKEN");
    });

    it("rejects it in a workflow a pull request starts", () => {
      const pr = smStep(pin).replace("on:\n  push:\n    branches: [deploy]\n", "on:\n  pull_request:\npermissions:\n  contents: read\n");
      expect(checkWorkflows(planted({ "bad.yml": pr })).join("\n")).toContain("reads a secret");
    });

    it("rejects any other repository secret, whatever workflow reads it", () => {
      const other = `${header}on:\n  push:\n    branches: [main]\njobs:\n  a:\n    runs-on: ubuntu-latest\n    env:\n      T: \${{ secrets.CLOUDFLARE_API_TOKEN }}\n`;
      expect(checkWorkflows(planted({ "bad.yml": other })).join("\n")).toContain("CLOUDFLARE_API_TOKEN");
      const elsewhere = `${header}on:\n  push:\n    branches: [main]\njobs:\n  a:\n    runs-on: ubuntu-latest\n    env:\n      T: \${{ secrets.SKILLS_READ_TOKEN }}\n`;
      expect(checkWorkflows(planted({ "bad.yml": elsewhere })).join("\n")).toContain("SKILLS_READ_TOKEN");
    });

    it("refuses any BWS_ACCESS_TOKEN mention when forbidBwsToken is set, including a SHA-pinned sm-action", () => {
      const pinned = planted({ "deploy.yml": smStep(pin) });
      expect(checkWorkflows(pinned)).toEqual([]);
      const strictProblems = checkWorkflows(pinned, { forbidBwsToken: true });
      expect(strictProblems).toHaveLength(1);
      expect(strictProblems[0]).toContain("deploy.yml:");
      expect(strictProblems[0]).toContain("BWS_ACCESS_TOKEN");

      const bracketed = `${header}on:\n  push:\n    branches: [deploy]\njobs:\n  a:\n    runs-on: ubuntu-latest\n    env:\n      T: \${{ secrets['BWS_ACCESS_TOKEN'] }}\n`;
      expect(checkWorkflows(planted({ "bracket.yml": bracketed }), { forbidBwsToken: true }).join("\n")).toContain(
        "BWS_ACCESS_TOKEN",
      );

      const envKey = `${header}on:\n  push:\n    branches: [deploy]\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo "$BWS_ACCESS_TOKEN"\n`;
      expect(checkWorkflows(planted({ "run.yml": envKey }), { forbidBwsToken: true }).join("\n")).toContain(
        "BWS_ACCESS_TOKEN",
      );

      const commentOnly = `${header}# Never uses BWS_ACCESS_TOKEN\non:\n  push:\n    branches: [main]\n${hosted}`;
      expect(checkWorkflows(planted({ "ok.yml": commentOnly }), { forbidBwsToken: true })).toEqual([]);
    });

    it("keeps self-hosted deploy rules unchanged when forbidBwsToken is set", () => {
      const okDeploy = `${header}on:\n  push:\n    branches: [deploy]\n  workflow_dispatch:\njobs:\n  a:\n    if: github.ref == 'refs/heads/deploy'\n    runs-on: [self-hosted, homelab, deploy]\n`;
      expect(checkWorkflows(planted({ "ok.yml": okDeploy }), { forbidBwsToken: true })).toEqual([]);

      const badDeploy = `${header}on:\n  push:\n    branches: [main]\njobs:\n  a:\n    if: github.ref == 'refs/heads/deploy'\n    runs-on: [self-hosted, homelab, deploy]\n`;
      expect(checkWorkflows(planted({ "bad.yml": badDeploy }), { forbidBwsToken: true }).join("\n")).toContain(
        "self-hosted job",
      );
    });
  });
});

describe("private values", () => {
  const read = (path: string) => readFileSync(join(root, path), "utf8");

  it("name their Secrets Manager keys in the collector .env.example and hold no value", () => {
    const text = read("apps/watchtower-collector/.env.example");
    for (const key of ["ARGUS_CLOUDFLARE_ACCOUNT_ID", "ARGUS_CLOUDFLARE_ZONE_ID", "ARGUS_WATCHTOWER_D1_DATABASE_ID"]) {
      expect(text, key).toContain(`# BWS secret ${key}:`);
    }
    expect(text).toMatch(/^CLOUDFLARE_ACCOUNT_ID=$/m);
    expect(text).toMatch(/^CLOUDFLARE_ZONE_ID=$/m);
    expect(text).toMatch(/^D1_DATABASES=argus-watchtower:$/m);
  });

  it("read the collector's private values from Secrets Manager by key name", () => {
    const deploy = read("apps/watchtower-collector/deploy.sh");
    for (const key of [
      "ARGUS_TAILSCALE_IP_HOMELAB",
      "ARGUS_TAILSCALE_IP_WSL2",
      "ARGUS_CLOUDFLARE_ACCOUNT_ID",
      "ARGUS_CLOUDFLARE_ZONE_ID",
      "ARGUS_WATCHTOWER_D1_DATABASE_ID",
    ]) {
      expect(deploy, key).toContain(key);
    }
  });

  it("keep the Worker's database id out of wrangler.jsonc, behind scripts/with-d1-id.sh", () => {
    const wrangler = read("apps/watchtower/wrangler.jsonc");
    expect(wrangler).toContain('"database_id": "00000000-0000-4000-8000-0000000000d1"');
    expect(read("apps/watchtower/package.json")).toContain("bash scripts/with-d1-id.sh wrangler deploy");
    expect(read(".github/workflows/watchtower-deploy-worker.yml")).toContain("ARGUS_WATCHTOWER_D1_DATABASE_ID=WATCHTOWER_D1_DATABASE_ID");
  });

  it(".env is ignored at the root, and the template is not", () => {
    const lines = read(".gitignore").split("\n");
    expect(lines).toContain("/.env");
    expect(lines).toContain("!/.env.example");
  });

  it("have a scrub config and script", () => {
    expect(read(".gitleaks.toml")).toContain("[[rules]]");
    expect(readFileSync(join(root, "scripts", "scrub-scan.sh"), "utf8")).toContain("scrub-scan: pass");
  });

  it("have the licence: Apache-2.0, and a NOTICE naming the owner and the year", () => {
    expect(read("LICENSE")).toContain("Apache License");
    expect(read("LICENSE")).toContain("Version 2.0, January 2004");
    expect(read("NOTICE")).toMatch(/Copyright 2026 Dean Stone/);
  });

  it("scripts/private-value.sh prints a set variable and fails with the key name when nothing supplies it", () => {
    const script = join(root, "scripts", "private-value.sh");
    const set = spawnSync("bash", [script, "ARGUS_TAILSCALE_IP_WSL2"], {
      encoding: "utf8",
      env: { PATH: "/usr/bin:/bin", HOME: "/nonexistent", ARGUS_TAILSCALE_IP_WSL2: "planted" },
    });
    expect(set.status).toBe(0);
    expect(set.stdout.trim()).toBe("planted");
    const unset = spawnSync("bash", [script, "ARGUS_TAILSCALE_IP_WSL2"], {
      encoding: "utf8",
      env: { PATH: "/usr/bin:/bin", HOME: "/nonexistent" },
    });
    expect(unset.status).not.toBe(0);
    expect(unset.stderr).toContain("ARGUS_TAILSCALE_IP_WSL2");
  });
});

// The scrub scan needs gitleaks and jq (the CI job installs gitleaks).
describe.skipIf(!haveGitleaks)("the scrub scan", () => {
  const scan = (...args: string[]) =>
    spawnSync("bash", [join(root, "scripts", "scrub-scan.sh"), ...args], { encoding: "utf8", cwd: root });

  it("finds nothing in the tree at HEAD", () => {
    const result = scan();
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("scrub-scan: pass (0 findings)");
  });

  it("passes a clean directory, placeholders and systemd instances", () => {
    const clean = planted({ "a.md": "nothing private here, write to owner@example.com, ssh git@github.com, postgres@15-main.service\n" });
    expect(scan(clean).status).toBe(0);
    const placeholders = planted({ "p.md": "100.64.0.2 box.tailnet-example.ts.net 00000000-0000-4000-8000-000000000001\n" });
    expect(scan(placeholders).status).toBe(0);
  });

  it("fails each private value kind and never prints the value", () => {
    // Built from parts so this file holds no private-looking value itself.
    const dot = ".";
    const values: Record<string, string> = {
      "tailnet-ip": ["100", "97", "96", "95"].join(dot),
      "lan-ip": ["192", "168", "7", "9"].join(dot),
      "tailnet-hostname": `box${dot}${["tail1a2b3", "ts", "net"].join(dot)}`,
      "personal-email": `someone@${["mail", "invalid-tld-example", "org"].join(dot)}`,
      "cloudflare-id": "ab".repeat(16),
      "access-team-domain": `team-xxxx${dot}${["cloudflareaccess", "com"].join(dot)}`,
    };
    for (const [rule, value] of Object.entries(values)) {
      const result = scan(planted({ "leak.txt": `value ${value}\n` }));
      expect(result.status, rule).toBe(1);
      expect(result.stdout, rule).toContain(rule);
      expect(result.stdout + result.stderr, rule).not.toContain(value);
    }
  });
});
