import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { writeSeal } from "../lib/delivery-seal.ts";

describe("delivery seal: approved", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nrv-seal-approved-"));
  fs.writeFileSync(path.join(root, "a.md"), "x");

  test("only a passing gate delivered clean is approved", () => {
    expect(writeSeal(root, { trace: "t1", gate: "pass", state: "delivered", files: ["a.md"] })?.approved).toBe(true);
  });

  test("a passing gate delivered with reservations is sealed, not approved", () => {
    expect(writeSeal(root, { trace: "t2", gate: "pass", state: "delivered_with_reservations", files: ["a.md"] })?.approved).toBe(false);
  });

  test("not_assessed is never approved", () => {
    expect(writeSeal(root, { trace: "t3", gate: "not_assessed", state: "delivered_with_reservations", files: ["a.md"] })?.approved).toBe(false);
  });
});
