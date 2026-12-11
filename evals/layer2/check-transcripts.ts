// Usage: npm run check:transcripts -- [dir]   (default: evals/layer2/transcripts)
// Prints a pass/fail table per transcript and check; exits 1 on any failure.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { check, type Transcript } from "./check.ts";

const dir = process.argv[2] ?? join(import.meta.dirname, "transcripts");
const files = readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
if (!files.length) {
  console.error(`No transcripts in ${dir}`);
  process.exit(1);
}

const results = files.map((f) => check(JSON.parse(readFileSync(join(dir, f), "utf8")) as Transcript));
const names = Object.keys(results[0].checks);
console.log(`| transcript | ${names.join(" | ")} |`);
console.log(`| --- | ${names.map(() => "---").join(" | ")} |`);
let failed = 0;
for (const r of results) {
  console.log(`| ${r.id} | ${names.map((n) => (r.checks[n].pass ? "pass" : `**FAIL** ${r.checks[n].detail ?? ""}`)).join(" | ")} |`);
  if (Object.values(r.checks).some((c) => !c.pass)) failed++;
}
console.log(`\n${results.length - failed}/${results.length} transcripts pass every check.`);
process.exit(failed ? 1 : 0);
