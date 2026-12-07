// activator-drop-sudo.test.ts — running as root, sudo goes away with its options.
//
// Docker field test, 2026-12-07: `curl … | sudo -E bash -` became
// `curl … | -E bash -` and failed with "-E: not found".
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

const { _dropSudo: dropSudo } = require(join(import.meta.dir, "..", "lib", "activator.js"));

describe("dropSudo", () => {
  test("a leading sudo", () => {
    expect(dropSudo("sudo apt-get install -y x")).toBe("apt-get install -y x");
  });
  test("sudo after && keeps the rest", () => {
    expect(dropSudo("a && sudo -E bash -")).toBe("a && bash -");
  });
  test("the NodeSource pipe", () => {
    expect(dropSudo("curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt-get install -y nodejs"))
      .toBe("curl -fsSL https://deb.nodesource.com/setup_22.x | bash - && apt-get install -y nodejs");
  });
  test("long options without a value", () => {
    expect(dropSudo("sudo --preserve-env=PATH -H make install")).toBe("make install");
  });
  test("an option with a value keeps sudo as written", () => {
    expect(dropSudo("sudo -u postgres psql -c 'select 1'")).toBe("sudo -u postgres psql -c 'select 1'");
  });
  test("a word that only contains sudo is untouched", () => {
    expect(dropSudo("pseudosudo --version")).toBe("pseudosudo --version");
  });
});
