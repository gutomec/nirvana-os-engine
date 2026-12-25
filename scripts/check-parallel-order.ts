#!/usr/bin/env bun
/**
 * check-parallel-order.ts — no test may count on the order in which parts run side by side end.
 *
 * Parts of a plan that start together end in whatever order their work takes. A test that read their events in
 * the order it saw them on one computer passed there and failed on another, where the second part ended first
 * (a Windows runner did that to a cost test of 0.19.50). This gate runs the test files whose plans run parts side
 * by side with the fake dispatch in its reverse mode (NIRVANA_TEST_PART_ORDER, tests/helpers/fake-dispatch.ts):
 * the parts a plan starts together end the other way round. A test that only passed in one order fails here.
 *
 * It also fails when the mode reached no part, so a test file that stops handing its environment down to the
 * parts cannot pass it by doing nothing.
 *
 * Usage: bun scripts/check-parallel-order.ts
 * Exit: 0 clean · 1 a test failed in the reverse order, or the mode reached no part
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const ROOT = path.resolve(import.meta.dir, "..");
/** The files whose plans start more than one part at once. */
const FILES = [
  "skills/harness/tests/multi-target-cli.test.ts",
  "skills/harness/tests/multi-target-dispatch-adapters.test.ts",
];

const folder = fs.mkdtempSync(path.join(os.tmpdir(), "nrv-part-order-"));
try {
  const r = spawnSync(process.execPath, ["test", ...FILES], {
    cwd: ROOT, stdio: ["ignore", "inherit", "inherit"], env: { ...process.env, NIRVANA_TEST_PART_ORDER: folder },
  });
  const reached = fs.readdirSync(folder).length;
  if (r.status !== 0) {
    console.error("check-parallel-order: a test failed with the parts of its plans ending in the reverse order. It counts on the order in which parts run side by side end: compare what they produce as a set, or sort it first.");
    process.exit(1);
  }
  if (reached === 0) {
    console.error("check-parallel-order: the reverse order reached no part. Every listed file must hand NIRVANA_TEST_PART_ORDER down to the parts it runs.");
    process.exit(1);
  }
  console.log(`check-parallel-order: ${FILES.length} file(s) pass with ${reached} part(s) ending in the reverse order`);
} finally {
  fs.rmSync(folder, { recursive: true, force: true });
}
