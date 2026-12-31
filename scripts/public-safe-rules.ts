import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// The public-repository workflow rules (argus#1207, map homelab#478; the models are
// deanjstone/sys-admin tests/bats/scripts/public-safe.bats and deanjstone/skills
// tests/test_public_safe.py). Reusable: any public repository runs the same check on its own
// workflow directory, with no dependency beyond Node 22:
//
//   node scripts/public-safe-rules.ts [--no-bws-token] [workflows-dir]
//
// It prints one line per violation and exits 1; with no violation it prints a pass line and
// exits 0. The default directory is this repository's .github/workflows. Pass --no-bws-token to
// fail a workflow that names BWS_ACCESS_TOKEN at all (the strict mode for public repositories
// that have moved to direct deploy; self-hosted rules stay unchanged).
//
// The repository goes public through a fresh-history cutover, so a pull request from a fork
// runs its workflows on this repository's behalf and every file is world-readable. These
// rules are enforced:
//   - jobs run on GitHub-hosted `ubuntu-latest`; the only other runners allowed are
//     `[self-hosted, homelab, deploy]` and `[self-hosted, wsl2-deploy]`, and only in a workflow
//     that a push to `deploy` (or a dispatch, which needs write access) alone starts, in a job
//     that refuses any other ref (GitHub, secure use of Actions: self-hosted runners "should
//     almost never be used for public repositories"; the fork-approval policy does not stop a
//     fork's pull request reaching one);
//   - no `pull_request_target`, no secret in a pull-request workflow beyond the read-only token;
//   - no value in an Actions secret (argus#59): a workflow reads GITHUB_TOKEN and the one
//     Secrets Manager token BWS_ACCESS_TOKEN, handed only to bitwarden/sm-action pinned by a full
//     commit SHA, which reads the values from the `actions` project of Secrets Manager. The one
//     exception is SKILLS_READ_TOKEN (see skillsReadTokenException);
//   - no private value in the tree (scripts/scrub-scan.sh, run by its own test).
// Workflows are read as text, as in deploy-branch.test.ts, so no YAML parser is needed.

const root = fileURLToPath(new URL("..", import.meta.url));

// argus#59: SKILLS_READ_TOKEN is the one repository secret a workflow may still read. It is a
// fine-grained PAT for the two private repositories the ecosystem-skills check reads; it is not
// set (the check skips), so there is no Secrets Manager key, and no id, to map until the owner
// issues the token. Delete this exception when ecosystem-skills.yml reads it through sm-action.
const skillsReadTokenException = { workflow: "ecosystem-skills.yml", secret: "SKILLS_READ_TOKEN" };

// GitHub runs a workflow file under either extension, so both are checked.
const isWorkflowFile = (name: string): boolean => /\.ya?ml$/.test(name);

const smActionPin = /uses:\s*bitwarden\/sm-action@[0-9a-f]{40}(?:\s+#.*)?$/;

// The WSL2 deploy workflows pick their runner by the repo variable DEPLOY_HOST (argus#482): `laptop`
// selects the laptop-deploy label, anything else the wsl2-deploy label. Only this exact expression is
// a self-hosted runner; any other expression fails the runs-on rule below.
export const deployHostRunsOn = "${{ vars.DEPLOY_HOST == 'laptop' && fromJSON('[\"self-hosted\",\"laptop-deploy\"]') || fromJSON('[\"self-hosted\",\"wsl2-deploy\"]') }}";

const allowedSelfHosted = ["[self-hosted, homelab, deploy]", "[self-hosted, wsl2-deploy]", deployHostRunsOn];

// The file without comment lines, so a comment may name what a workflow avoids.
export const code = (text: string): string =>
  text
    .split("\n")
    .filter((line) => !/^\s*#/.test(line))
    .join("\n");

// The top-level keys under `on:` (push, pull_request, ...).
export function onKeys(text: string): string[] {
  const keys: string[] = [];
  let inOn = false;
  for (const line of code(text).split("\n")) {
    if (/^on:/.test(line)) {
      inOn = true;
      continue;
    }
    if (inOn && /^\S/.test(line)) inOn = false;
    const match = /^ {2}([A-Za-z_]+):/.exec(line);
    if (inOn && match) keys.push(match[1]);
  }
  return keys;
}

export interface CheckWorkflowsOptions {
  forbidBwsToken?: boolean;
}

// Every `secrets.X` a workflow reads, and whether each use of BWS_ACCESS_TOKEN is the access_token
// input of a bitwarden/sm-action step pinned by a full commit SHA (or forbidden outright when
// forbidBwsToken is set).
function secretProblems(name: string, text: string, options: CheckWorkflowsOptions = {}): string[] {
  const problems: string[] = [];
  const lines = code(text).split("\n");
  lines.forEach((line, index) => {
    let reportedBwsOnLine = false;
    for (const match of line.matchAll(/secrets\.([A-Za-z0-9_]+)/g)) {
      const secret = match[1];
      if (secret === "GITHUB_TOKEN") continue;
      if (secret === "BWS_ACCESS_TOKEN") {
        if (options.forbidBwsToken) {
          problems.push(`${name}: BWS_ACCESS_TOKEN is forbidden`);
          reportedBwsOnLine = true;
          continue;
        }
        const inputLine = /^\s+access_token:\s*\$\{\{ secrets\.BWS_ACCESS_TOKEN \}\}\s*$/.test(line);
        // The `with:` block of the step: back to the `- ` that opens it must hold the pinned `uses:`.
        let start = index;
        while (start > 0 && !/^\s+- /.test(lines[start])) start -= 1;
        const step = lines.slice(start, index + 1).join("\n");
        const pinned = step.split("\n").some((stepLine) => smActionPin.test(stepLine.replace(/^\s+- /, "  ")));
        if (!inputLine || !pinned) problems.push(`${name}: BWS_ACCESS_TOKEN used other than as the access_token of a bitwarden/sm-action step pinned by a full commit SHA`);
      } else if (!(name === skillsReadTokenException.workflow && secret === skillsReadTokenException.secret)) {
        problems.push(`${name}: reads the repository secret ${secret} (read it from Secrets Manager through sm-action)`);
      }
    }
    if (options.forbidBwsToken && !reportedBwsOnLine && /\bBWS_ACCESS_TOKEN\b/.test(line)) {
      problems.push(`${name}: BWS_ACCESS_TOKEN is forbidden`);
    }
  });
  return problems;
}

// The `branches:` list of the push trigger, e.g. "[deploy]".
function pushBranches(text: string): string {
  const lines = code(text).split("\n");
  const start = lines.findIndex((line) => /^ {2}push:/.test(line));
  if (start === -1) return "";
  for (const line of lines.slice(start + 1)) {
    if (/^ {2}\S/.test(line) || /^\S/.test(line)) break;
    const match = /^ {4}branches: (.+)$/.exec(line);
    if (match) return match[1].trim();
  }
  return "";
}

// The `if:` lines of every job whose runs-on is one of the self-hosted label sets.
function selfHostedJobsRefuseOtherRefs(text: string): boolean {
  const blocks = code(text).split(/\n {2}(?=[A-Za-z0-9_-]+:\n)/);
  return blocks
    .filter((block) => block.includes("runs-on: [self-hosted") || block.includes(`runs-on: ${deployHostRunsOn}`))
    .every((block) => /\n {4}if: .*github\.ref == 'refs\/heads\/deploy'/.test(`\n${block}`));
}

// A pull-request workflow either grants contents: read at the top, or grants nothing at the top
// and states read-only permissions on each job (frontend#236; argus-config#1788 needs pull-requests: read).
function pullRequestPermissionsOk(text: string): boolean {
  if (/^permissions:\n {2}contents: read$/m.test(text)) return true;
  if (!/^permissions: \{\}$/m.test(text)) return false;
  const jobBlocks = [...text.matchAll(/^ {4}permissions:\n((?: {6}.*\n?)+)/gm)].map((match) => match[1]);
  return jobBlocks.length > 0 && jobBlocks.every((block) =>
    block.split("\n").filter(Boolean).every((line) => /^ {6}(contents|pull-requests): read$/.test(line)));
}

// One line per violation of the rules above, each naming its workflow file; empty when the
// directory passes.
export function checkWorkflows(dir: string, options: CheckWorkflowsOptions = {}): string[] {
  const problems: string[] = [];
  for (const name of readdirSync(dir).filter(isWorkflowFile)) {
    const text = readFileSync(join(dir, name), "utf8");
    const body = code(text);
    if (/pull_request_target/.test(body)) problems.push(`${name}: pull_request_target`);
    if (/CI_RUNS_ON|vars\.[A-Z_]*RUNS_ON|runner\.environment/.test(body)) {
      problems.push(`${name}: a runner-selecting variable or runner.environment test`);
    }
    if (/uses:\s*deanjstone\//.test(body)) problems.push(`${name}: uses an action or workflow from a repository of the owner`);
    problems.push(...secretProblems(name, text, options));

    const keys = onKeys(text);
    const runners = [...body.matchAll(/^\s*runs-on:\s*(.*\S)\s*$/gm)].map((match) => match[1]);
    if (runners.length === 0) problems.push(`${name}: no runs-on`);
    for (const runner of runners) {
      if (runner === "ubuntu-latest") continue;
      if (!allowedSelfHosted.includes(runner)) {
        problems.push(`${name}: runs-on '${runner}'`);
        continue;
      }
      const onlyDeployPush = keys.every((key) => key === "push" || key === "workflow_dispatch") && pushBranches(text) === "[deploy]";
      if (!onlyDeployPush) problems.push(`${name}: a self-hosted job in a workflow that a push to deploy alone does not start`);
      if (!selfHostedJobsRefuseOtherRefs(text)) problems.push(`${name}: a self-hosted job that does not refuse a ref other than deploy`);
    }

    if (keys.includes("pull_request")) {
      const secrets = [...body.matchAll(/secrets\.([A-Za-z0-9_]+)/g)].map((match) => match[1]).filter((secret) => secret !== "GITHUB_TOKEN");
      if (secrets.length > 0) problems.push(`${name}: a pull-request workflow reads a secret`);
      if (!pullRequestPermissionsOk(body)) {
        problems.push(`${name}: a pull-request workflow without top-level permissions: contents: read, or per-job read-only permissions`);
      }
    }
  }
  return problems;
}

// Command-line entry: node scripts/public-safe-rules.ts [--no-bws-token] [workflows-dir]
const isEntryPoint = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntryPoint) {
  let forbidBwsToken = false;
  let dirArg: string | undefined;
  let endOfOptions = false;
  for (const arg of process.argv.slice(2)) {
    if (!endOfOptions && arg === "--") {
      endOfOptions = true;
      continue;
    }
    if (!endOfOptions && arg === "--no-bws-token") {
      forbidBwsToken = true;
      continue;
    }
    if (!endOfOptions && arg.startsWith("-")) {
      console.error(`public-safe: unknown option: ${arg}`);
      console.error("usage: node scripts/public-safe-rules.ts [--no-bws-token] [workflows-dir]");
      process.exit(2);
    }
    if (dirArg !== undefined) {
      console.error(`public-safe: unexpected argument: ${arg}`);
      console.error("usage: node scripts/public-safe-rules.ts [--no-bws-token] [workflows-dir]");
      process.exit(2);
    }
    dirArg = arg;
  }

  const dir = dirArg ?? join(root, ".github", "workflows");
  if (!existsSync(dir)) {
    console.error(`public-safe: no such directory: ${dir}`);
    process.exit(2);
  }
  const workflowCount = readdirSync(dir).filter(isWorkflowFile).length;
  const problems = checkWorkflows(dir, { forbidBwsToken });
  if (problems.length === 0) {
    console.log(`public-safe: pass (${workflowCount} workflows)`);
    process.exit(0);
  }
  for (const problem of problems) console.log(problem);
  console.log(`public-safe: fail (${problems.length} findings)`);
  process.exit(1);
}
