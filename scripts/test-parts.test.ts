import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";

// CI splits the tests over several runners. These tests hold that split
// together: every part runs, and the one check the ruleset of main requires
// is green only when all of them are.
const WORKFLOW = fs.readFileSync(
  path.join(import.meta.dir, "../.github/workflows/code-quality.yml"),
  "utf-8"
);

const [, parts = "", gate = ""] = WORKFLOW.split(/^ {2}test(?:-part)?:$/mu);

describe("the parts of the Test check", () => {
  test("every command splits by the number of parts that run", () => {
    const listed = /part: \[(?<list>[^\]]+)\]/u.exec(parts)?.groups?.list ?? "";
    const numbers = listed.split(", ").map(Number);

    const totals = [
      ...parts.matchAll(/--shard=\$\{\{ matrix\.part \}\}\/(?<total>\d+)/gu),
    ].map((match) => Number(match.groups?.total));

    expect(numbers).toEqual(numbers.map((_, index) => index + 1));
    expect(totals).toEqual([numbers.length, numbers.length]);
  });

  test("the required check runs even when a part failed", () => {
    expect(gate).toContain("name: Test\n");
    expect(gate).toContain("if: always()\n");
    expect(gate).toContain("needs: test-part\n");
  });

  test.skipIf(process.platform === "win32").each([
    ["success", 0],
    ["failure", 1],
    ["cancelled", 1],
    ["skipped", 1],
    ["", 1],
  ])("parts that ended as %j give the exit code %i", (result, code) => {
    const [, script] = gate.split("run: |\n");

    const { exitCode } = Bun.spawnSync(["bash", "-e", "-c", script], {
      env: { ...process.env, RESULT: result },
    });

    expect(exitCode).toBe(code);
  });
});
