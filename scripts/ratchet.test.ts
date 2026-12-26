import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { countPattern, runRatchets } from "./ratchet.mjs";

const ruleSource = `export const message = "Handle the error instead of swallowing it.";
export const include = ["scripts/**/*.ts"];
export const pattern = /catch\\s*(\\([^)]*\\))?\\s*\\{\\s*\\}/g;
`;

let root: string;

function writeSource(file: string, text: string): void {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), text);
}

function writeBaseline(counts: Record<string, number>): void {
  mkdirSync(path.join(root, "scripts/ratchets"), { recursive: true });
  writeFileSync(path.join(root, "scripts/ratchets/no-silent-catch.baseline.json"), JSON.stringify(counts));
}

function readBaseline(): Record<string, number> {
  return JSON.parse(readFileSync(path.join(root, "scripts/ratchets/no-silent-catch.baseline.json"), "utf8"));
}

const silentCatch = "try { run() } catch (error) {}\n";

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "ratchet-"));
  mkdirSync(path.join(root, "scripts/ratchets"), { recursive: true });
  writeFileSync(path.join(root, "scripts/ratchets/no-silent-catch.mjs"), ruleSource);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("countPattern", () => {
  it("counts every match of a global pattern", async () => {
    expect(countPattern(silentCatch + silentCatch, /catch\s*(\([^)]*\))?\s*\{\s*\}/g)).toBe(2);
  });

  it("counts nothing when the code handles the error", async () => {
    expect(countPattern("try { run() } catch (error) { log(error) }\n", /catch\s*(\([^)]*\))?\s*\{\s*\}/g)).toBe(0);
  });
});

describe("runRatchets", () => {
  it("fails a new violation in a file the baseline does not list", async () => {
    writeBaseline({});
    writeSource("scripts/new.ts", silentCatch);

    const result = await runRatchets({ root, files: ["scripts/new.ts"] });

    expect(result.status).toBe(1);
    expect(result.lines.join("\n")).toContain("scripts/new.ts: 1 found, 0 allowed");
  });

  it("passes a file at its frozen count", async () => {
    writeBaseline({ "scripts/old.ts": 2 });
    writeSource("scripts/old.ts", silentCatch + silentCatch);

    expect((await runRatchets({ root, files: ["scripts/old.ts"] })).status).toBe(0);
  });

  it("fails a file that grows past its frozen count", async () => {
    writeBaseline({ "scripts/old.ts": 2 });
    writeSource("scripts/old.ts", silentCatch + silentCatch + silentCatch);

    const result = await runRatchets({ root, files: ["scripts/old.ts"] });

    expect(result.status).toBe(1);
    expect(result.lines.join("\n")).toContain("scripts/old.ts: 3 found, 2 allowed");
  });

  it("passes a file that improved and leaves the baseline alone without --tighten", async () => {
    writeBaseline({ "scripts/old.ts": 2 });
    writeSource("scripts/old.ts", silentCatch);

    const result = await runRatchets({ root, files: ["scripts/old.ts"] });

    expect(result.status).toBe(0);
    expect(readBaseline()).toEqual({ "scripts/old.ts": 2 });
  });

  it("--tighten lowers an improved file's count in the baseline", async () => {
    writeBaseline({ "scripts/old.ts": 2 });
    writeSource("scripts/old.ts", silentCatch);

    const result = await runRatchets({ root, files: ["scripts/old.ts"], tighten: true });

    expect(result.status).toBe(0);
    expect(readBaseline()).toEqual({ "scripts/old.ts": 1 });
  });

  it("--tighten drops a file that has no violations left", async () => {
    writeBaseline({ "scripts/old.ts": 2 });
    writeSource("scripts/old.ts", "export const clean = true;\n");

    await runRatchets({ root, files: ["scripts/old.ts"], tighten: true });

    expect(readBaseline()).toEqual({});
  });

  it("--tighten never raises a count, so a regression still fails", async () => {
    writeBaseline({ "scripts/old.ts": 1 });
    writeSource("scripts/old.ts", silentCatch + silentCatch + silentCatch);

    const result = await runRatchets({ root, files: ["scripts/old.ts"], tighten: true });

    expect(result.status).toBe(1);
    expect(readBaseline()).toEqual({ "scripts/old.ts": 1 });
  });

  it("ignores files outside the rule's include globs", async () => {
    writeBaseline({});
    writeSource("apps/x/src/a.ts", silentCatch);

    expect((await runRatchets({ root, files: ["apps/x/src/a.ts"] })).status).toBe(0);
  });
});
