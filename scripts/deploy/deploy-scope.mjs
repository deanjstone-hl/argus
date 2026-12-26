#!/usr/bin/env node
// Decides whether one deployed app must redeploy on a `deploy` push (argus#351).
//
// A push that changes only pnpm-lock.yaml used to start no deploy workflow, so a dependency fix
// promoted to `deploy` never reached the running app. Each app workflow now starts on the lockfile
// too, and this script answers, per app: did its own files change, did an install input outside it
// change, or did the resolved dependency set of its importer change between the two commits.
//
// CLI (run from a checkout with full history):
//   node scripts/deploy/deploy-scope.mjs --importer apps/agent-engine \
//     --prefix apps/agent-engine/ --before <sha> --after <sha>
// Prints `deploy=true|false` to $GITHUB_OUTPUT (or stdout) and the reason to stderr.
// A manual dispatch (GITHUB_EVENT_NAME=workflow_dispatch) always deploys.

import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const LOCKFILE = "pnpm-lock.yaml";
// Root files that change how every app installs. A change to any of them deploys every app.
const INSTALL_INPUTS = ["pnpm-workspace.yaml", ".npmrc", "package.json"];
const LINK_PROTOCOLS = ["link:", "file:"];

function stripQuotes(text) {
  return text.replace(/^['"]|['"]$/g, "");
}

function splitEntry(line) {
  const quoted = line.match(/^(['"])(.*?)\1:(?:\s+(.*))?$/);
  if (quoted) {
    return { key: quoted[2], value: stripQuotes((quoted[3] ?? "").trim()) };
  }
  const plain = line.match(/^([^:]+?):(?:\s+(.*))?$/);
  if (plain) {
    return { key: stripQuotes(plain[1]), value: stripQuotes((plain[2] ?? "").trim()) };
  }
  return { key: line, value: "" };
}

function isLinkValue(value) {
  return LINK_PROTOCOLS.some((protocol) => value.startsWith(protocol));
}

// Reads the two parts of a pnpm v9 lockfile this decision needs: each importer's direct edges
// (`importers:`) and each package snapshot's edges (`snapshots:`). Edges are `name@version` keys,
// the same form as the snapshot keys, peer suffix included.
export function parseLockfile(text) {
  const importers = new Map();
  const snapshots = new Map();
  let section = "";
  let importer = null;
  let snapshot = null;
  let importerDependency = "";

  for (const raw of text.split("\n")) {
    if (raw.trim() === "" || raw.trimStart().startsWith("#")) {
      continue;
    }
    const indent = raw.length - raw.trimStart().length;
    const { key, value } = splitEntry(raw.trim());

    if (indent === 0) {
      section = key;
      importer = null;
      snapshot = null;
      continue;
    }

    if (section === "importers") {
      if (indent === 2) {
        importer = { edges: [] };
        importers.set(key, importer);
        importerDependency = "";
      } else if (indent === 6 && importer) {
        importerDependency = key;
      } else if (indent === 8 && importer && key === "version" && importerDependency && !isLinkValue(value)) {
        importer.edges.push(`${importerDependency}@${value}`);
      }
    }

    if (section === "snapshots") {
      if (indent === 2) {
        snapshot = { edges: [] };
        snapshots.set(key, snapshot);
      } else if (indent === 6 && snapshot && value !== "" && !isLinkValue(value)) {
        snapshot.edges.push(`${key}@${value}`);
      }
    }
  }

  return { importers, snapshots };
}

// Every package an importer resolves to, transitively, sorted. Null when the lockfile does not list
// the importer.
export function resolvedPackages(lock, importerPath) {
  const importer = lock.importers.get(importerPath);
  if (!importer) {
    return null;
  }
  const seen = new Set();
  const pending = [...importer.edges];
  while (pending.length > 0) {
    const packageKey = pending.pop();
    if (seen.has(packageKey)) {
      continue;
    }
    seen.add(packageKey);
    for (const edge of lock.snapshots.get(packageKey)?.edges ?? []) {
      pending.push(edge);
    }
  }
  return [...seen].sort();
}

export function decideDeploy({ changedFiles, importerPath, prefixes, baseLock, headLock }) {
  if (changedFiles.some((file) => INSTALL_INPUTS.includes(file))) {
    return { deploy: true, reason: "an install input changed" };
  }
  if (changedFiles.some((file) => prefixes.some((prefix) => file.startsWith(prefix)))) {
    return { deploy: true, reason: "the app's own files changed" };
  }
  if (changedFiles.includes(LOCKFILE)) {
    if (!baseLock || !headLock) {
      return { deploy: true, reason: "a lockfile could not be read" };
    }
    const before = resolvedPackages(baseLock, importerPath);
    const after = resolvedPackages(headLock, importerPath);
    if (!before || !after) {
      return { deploy: true, reason: `${importerPath} is missing from a lockfile` };
    }
    if (before.join("\n") !== after.join("\n")) {
      return { deploy: true, reason: "its resolved dependencies changed" };
    }
  }
  return { deploy: false, reason: "nothing this app installs or ships changed" };
}

function git(args) {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

function readLockfileAt(commit) {
  try {
    return parseLockfile(git(["show", `${commit}:${LOCKFILE}`]));
  } catch {
    return null;
  }
}

function parseArguments(argv) {
  const options = { importer: "", prefixes: [], before: "", after: "" };
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1] ?? "";
    if (flag === "--importer") {
      options.importer = value;
    } else if (flag === "--prefix") {
      options.prefixes.push(value);
    } else if (flag === "--before") {
      options.before = value;
    } else if (flag === "--after") {
      options.after = value;
    } else {
      throw new Error(`unknown argument: ${flag}`);
    }
  }
  if (!options.importer || options.prefixes.length === 0 || !options.after) {
    throw new Error("usage: --importer <path> --prefix <path/>... --before <sha> --after <sha>");
  }
  return options;
}

function emit(deploy, reason) {
  process.stderr.write(`deploy-scope: deploy=${deploy} (${reason})\n`);
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `deploy=${deploy}\n`);
  } else {
    process.stdout.write(`deploy=${deploy}\n`);
  }
}

function main(argv) {
  const options = parseArguments(argv);
  if (process.env.GITHUB_EVENT_NAME === "workflow_dispatch") {
    emit(true, "manual dispatch");
    return;
  }
  if (!options.before || /^0+$/.test(options.before)) {
    emit(true, "no base commit to compare");
    return;
  }
  const changedFiles = git(["diff", "--name-only", options.before, options.after])
    .split("\n")
    .filter(Boolean);
  const decision = decideDeploy({
    changedFiles,
    importerPath: options.importer,
    prefixes: options.prefixes,
    baseLock: changedFiles.includes(LOCKFILE) ? readLockfileAt(options.before) : null,
    headLock: changedFiles.includes(LOCKFILE) ? readLockfileAt(options.after) : null,
  });
  emit(decision.deploy, decision.reason);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2));
}
