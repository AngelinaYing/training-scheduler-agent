import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { check, type Transcript } from "../evals/layer2/check.ts";

const load = (f: string) => JSON.parse(readFileSync(new URL(`../evals/layer2/examples/${f}`, import.meta.url), "utf8")) as Transcript;

describe("Layer 2 transcript checker", () => {
  it("passes a transcript that follows the skill", () => {
    const r = check(load("good-weekly.json"));
    for (const [name, c] of Object.entries(r.checks)) expect(c.pass, `${name}: ${c.detail}`).toBe(true);
  });
  it("catches every rule broken in the bad transcript", () => {
    const r = check(load("bad-weekly.json"));
    expect(r.checks.tool_order.pass).toBe(false);
    expect(r.checks.no_invented_times.pass).toBe(false);
    expect(r.checks.no_invented_times.detail).toContain("07:15");
    expect(r.checks.no_write_before_yes.pass).toBe(false);
    expect(r.checks.cycle_phase_one_word.pass).toBe(false);
    expect(r.checks.missing_input_stated.pass).toBe(false);
  });
});
