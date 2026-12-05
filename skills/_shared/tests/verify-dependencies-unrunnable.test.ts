// The squad verifier flags, where a squad is written, every dependencies.yaml
// entry an engine before 0.19.11 cannot run as written (field report,
// 2026-12-04). 0.19.11 tolerates them; a buyer on an older engine does not.

import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dependencyProblems } from "../lib/verify/kinds/squad.ts";

function problems(yaml: string): string[] {
  const dir = mkdtempSync(join(tmpdir(), "deps-unrunnable-"));
  try {
    writeFileSync(join(dir, "dependencies.yaml"), yaml);
    return dependencyProblems(join(dir, "dependencies.yaml"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("each shape an older engine cannot run is named", () => {
  const p = problems([
    "system:",
    "  - name: a",
    "    install: { darwin: 'open https://x.invalid', linux: 'true', windows: 'winget install a', fallback: 'see site' }",
    "  - name: b",
    "    optional: true",
    "    install: { darwin: 'brew install b' }",
    "post_install:",
    "  - 'nrv deps link .'",
    "  - { name: x, command: 'echo x' }",
    "",
  ].join("\n"));
  expect(p.some((l) => l.includes("install.darwin installs nothing"))).toBe(true);
  expect(p.some((l) => l.includes("install.linux does nothing"))).toBe(true);
  expect(p.some((l) => l.includes("install.windows is read only from 0.19.11"))).toBe(true);
  expect(p.some((l) => l.includes("install.fallback is not a platform"))).toBe(true);
  expect(p.some((l) => l.startsWith("system b: optional"))).toBe(true);
  expect(p.some((l) => l.includes("relative path"))).toBe(true);
  expect(p.some((l) => l.includes("is not a shell line"))).toBe(true);
});

test("the canonical form passes", () => {
  expect(problems([
    "system:",
    "  - name: a",
    "    check: 'a --version'",
    "    install: { darwin: 'brew install a', linux: 'sudo apt-get install -y a' }",
    "    manual: { win32: 'Download it from https://x.invalid' }",
    "  - name: b",
    "    optional: true",
    "    manual: { darwin: 'brew install b' }",
    "post_install:",
    "  - 'cd ~/.nirvana/envs/s && ./node_modules/.bin/s --version'",
    "",
  ].join("\n"))).toEqual([]);
});

// The activator reads `filename` only; `file` was ignored without a word, and a
// Hugging Face entry without a file pulled the whole repository (field test, 2026-12-05).
test("model entries the activator would misread are named", () => {
  const p = problems([
    "models:",
    "  - { name: a, source: url, url: 'https://x.invalid/a.bin', file: a.bin }",
    "  - { name: b, source: url, url: 'https://x.invalid/b.bin' }",
    "  - { name: c, source: huggingface, repo: org/c }",
    "  - { name: d, source: huggingface, repo: org/d, size_gb: 12 }",
    "  - { name: e, source: huggingface, repo: org/e, filename: e.bin }",
    "",
  ].join("\n"));
  expect(p.some((l) => l.startsWith("models a:") && l.includes("`file` is not read"))).toBe(true);
  expect(p.some((l) => l.startsWith("models b:") && l.includes("needs `filename`"))).toBe(true);
  expect(p.some((l) => l.startsWith("models c:") && l.includes("whole repository"))).toBe(true);
  expect(p.some((l) => l.startsWith("models d:"))).toBe(false);
  expect(p.some((l) => l.startsWith("models e:"))).toBe(false);
});
