#!/usr/bin/env node
// Ratchet checks: each rule in scripts/ratchets/ freezes today's violation count per file in its
// baseline (scripts/ratchets/<rule>.baseline.json). Existing code is allowed; a file over its frozen
// count fails. `--tighten` lowers a baseline once a file improves, and never raises one.
//
//   node scripts/ratchet.mjs              check every rule; exit 1 on a new or grown violation
//   node scripts/ratchet.mjs --tighten    also lower baselines for files that improved
//
// A rule file exports `message` (what to do instead), `include` (globs of tracked paths), an optional
// `exclude` (globs to skip, e.g. test fixtures) and `pattern` (a global RegExp; each match is one violation).
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const rulesRelativeDir = "scripts/ratchets";

export function countPattern(text, pattern) {
  return [...text.matchAll(pattern)].length;
}

export function trackedFiles(root) {
  return execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 1 << 28,
  })
    .split("\0")
    .filter(Boolean);
}

export async function loadRules(rulesDir) {
  if (!existsSync(rulesDir)) return [];
  const ruleFiles = readdirSync(rulesDir)
    .filter((file) => file.endsWith(".mjs"))
    .sort();
  return Promise.all(
    ruleFiles.map(async (file) => {
      const name = path.basename(file, ".mjs");
      const rule = await import(pathToFileURL(path.join(rulesDir, file)).href);
      if (typeof rule.message !== "string" || !rule.message) {
        throw new Error(`${name}: export a message that says what to do instead`);
      }
      if (!Array.isArray(rule.include) || rule.include.length === 0) {
        throw new Error(`${name}: export a non-empty include list of globs`);
      }
      if (!(rule.pattern instanceof RegExp) || !rule.pattern.global) {
        throw new Error(`${name}: export a global RegExp as pattern`);
      }
      return {
        name,
        message: rule.message,
        include: rule.include,
        exclude: rule.exclude ?? [],
        pattern: rule.pattern,
        baselinePath: path.join(rulesDir, `${name}.baseline.json`),
      };
    }),
  );
}

function readBaseline(baselinePath) {
  return existsSync(baselinePath) ? JSON.parse(readFileSync(baselinePath, "utf8")) : {};
}

function formatBaseline(baseline) {
  const sorted = Object.fromEntries(Object.entries(baseline).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  return `${JSON.stringify(sorted, null, 2)}\n`;
}

// Counts per file for one rule, over the tracked files its include globs select (less its exclude globs).
function countViolations(rule, files, root) {
  const counts = new Map();
  for (const file of files) {
    if (!rule.include.some((glob) => path.matchesGlob(file, glob))) continue;
    if (rule.exclude.some((glob) => path.matchesGlob(file, glob))) continue;
    const count = countPattern(readFileSync(path.join(root, file), "utf8"), rule.pattern);
    if (count > 0) counts.set(file, count);
  }
  return counts;
}

// The baseline lowered to each file's current count, never raised, and without files now at zero.
export function tightenBaseline(baseline, counts) {
  const tightened = {};
  for (const [file, allowed] of Object.entries(baseline)) {
    const found = counts.get(file) ?? 0;
    const next = Math.min(allowed, found);
    if (next > 0) tightened[file] = next;
  }
  return tightened;
}

export async function runRatchets({ root = repoRoot, files, tighten = false } = {}) {
  const rules = await loadRules(path.join(root, rulesRelativeDir));
  const trackedPaths = files ?? trackedFiles(root);
  const lines = [];
  let status = 0;

  for (const rule of rules) {
    const baseline = readBaseline(rule.baselinePath);
    const counts = countViolations(rule, trackedPaths, root);
    const over = [...counts].filter(([file, found]) => found > (baseline[file] ?? 0));

    for (const [file, found] of over) {
      lines.push(`${rule.name}: ${file}: ${found} found, ${baseline[file] ?? 0} allowed. ${rule.message}`);
    }
    if (over.length > 0) status = 1;

    if (tighten) {
      const tightened = tightenBaseline(baseline, counts);
      if (JSON.stringify(tightened) !== JSON.stringify(baseline)) {
        writeFileSync(rule.baselinePath, formatBaseline(tightened));
        lines.push(`${rule.name}: baseline tightened (${Object.keys(tightened).length} files listed)`);
      }
    }
  }
  return { status, lines };
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli) {
  const result = await runRatchets({ tighten: process.argv.includes("--tighten") });
  for (const line of result.lines) console.log(line);
  process.exitCode = result.status;
}
