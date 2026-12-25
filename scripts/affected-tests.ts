#!/usr/bin/env bun
// affected-tests.ts — the tests a change asks for, so a change is checked
// without the whole suite: the tests that are new or changed, the ones that
// import a changed file (directly or through other files), and the ones that
// name a changed file in a string, as a test that starts a script does
// (`path.join(SKILLS, "harness", "scripts", "ask-person.ts")`). A change to
// what every test loads (the test preload, bunfig.toml, package.json, bun.lock)
// asks for the whole suite, which runs only with --all.
//
//   bun scripts/affected-tests.ts            says which tests, and why
//   bun scripts/affected-tests.ts --files    prints only their paths, one per line
//   bun scripts/affected-tests.ts --run      runs them, from the root as every engine test must
//   --since <tag or commit>                  compares with that instead of the last tag
//   --all                                    lets --run run the whole suite when the change asks for it
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";

const root = join(import.meta.dir, "..");
const args = process.argv.slice(2);
const flag = (name: string) => args.includes(name);
const valueOf = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);

/** What every test loads: a change here can break any of them. */
const EVERY_TEST = new Set(["skills/test-preload.ts", "bunfig.toml", "package.json", "bun.lock"]);
/** Where the code lives, for the import graph; the tests are under skills. */
const CODE_DIRS = ["skills", "scripts", "bin"];
const CODE = /\.(ts|mts|js|mjs|cjs)$/;
const TEST = /\.test\.(ts|mts|js|mjs)$/;
/** Left out as bunfig.toml leaves them out: Orca's own test kit runs those. */
const IGNORED = /(^|\/)(node_modules|orca-plugin)\//;
/** Names too common to find a file by: a test must also name the folder it is in. */
const COMMON = new Set(["index.ts", "index.js", "SKILL.md", "README.md", "package.json", "config.yaml", "types.ts", "utils.ts", "main.ts", "cli.ts"]);

function git(...command: string[]): string {
  const done = Bun.spawnSync(["git", ...command], { cwd: root, stderr: "pipe" });
  if (done.exitCode !== 0) throw new Error(`git ${command.join(" ")}: ${done.stderr.toString().trim()}`);
  return done.stdout.toString();
}
const lines = (text: string) => text.split("\n").map((line) => line.trim()).filter(Boolean);

const since = valueOf("--since") ?? lines(git("describe", "--tags", "--abbrev=0"))[0];
if (!since) throw new Error("no tag to compare with: pass --since <tag or commit>");

/** What changed since `since`: committed, in the working tree, and new files git does not ignore. */
const changed = [...new Set([...lines(git("diff", "--name-only", since)), ...lines(git("ls-files", "--others", "--exclude-standard"))])]
  .map((file) => file.split(sep).join("/"))
  .filter((file) => !IGNORED.test(file));

/** Every file of the engine's code, tracked or new. */
const codeFiles = [...new Set([...lines(git("ls-files", ...CODE_DIRS)), ...lines(git("ls-files", "--others", "--exclude-standard", ...CODE_DIRS))])]
  .filter((file) => CODE.test(file) && !IGNORED.test(file) && existsSync(join(root, file)));
const tests = codeFiles.filter((file) => file.startsWith("skills/") && TEST.test(file));
const texts = new Map<string, string>();
const textOf = (file: string) => {
  let text = texts.get(file);
  if (text === undefined) {
    try { text = readFileSync(join(root, file), "utf8"); } catch { text = ""; }
    texts.set(file, text);
  }
  return text;
};

/** The file an import names, relative to the root, when it is one of the engine's. */
function resolveImport(from: string, spec: string): string | null {
  if (!spec.startsWith(".")) return null;
  const base = resolve(root, dirname(from), spec);
  const tries = [base, `${base}.ts`, `${base}.js`, base.replace(/\.js$/, ".ts"), base.replace(/\.mjs$/, ".mts"), join(base, "index.ts"), join(base, "index.js")];
  for (const candidate of tries) {
    try { if (statSync(candidate).isFile()) return relative(root, candidate).split(sep).join("/"); } catch { /* not this one */ }
  }
  return null;
}

/** Who imports each file: static, dynamic and require imports, and `import "x"` alone. A type-only import runs
 *  nothing, and the engine has no type check, so it asks for no test. */
const importers = new Map<string, Set<string>>();
const IMPORT = /\bfrom\s*["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']\s*\)|\brequire\s*\(\s*["']([^"']+)["']\s*\)|^\s*import\s+["']([^"']+)["']/gm;
const TYPE_ONLY = /\b(?:import|export)\s+type\s[^;]*?\bfrom\s*["'][^"']+["']/gs;
for (const file of codeFiles) {
  for (const match of textOf(file).replace(TYPE_ONLY, "").matchAll(IMPORT)) {
    const target = resolveImport(file, match[1] ?? match[2] ?? match[3] ?? match[4]!);
    if (!target || target === file) continue;
    let who = importers.get(target);
    if (!who) importers.set(target, (who = new Set()));
    who.add(file);
  }
}

/** Each test asked for, with why: the first reason found is kept. */
const asked = new Map<string, string>();
const ask = (test: string, why: string) => { if (!asked.has(test) && existsSync(join(root, test))) asked.set(test, why); };
const whole = changed.filter((file) => EVERY_TEST.has(file));

for (const file of changed) if (TEST.test(file) && file.startsWith("skills/")) ask(file, "new or changed");

// What a changed file reaches through the files that import it, each with the changed file it came from.
const reached = new Map<string, string>();
const queue = changed.filter((file) => CODE.test(file) && existsSync(join(root, file)));
for (const file of queue) reached.set(file, file);
while (queue.length) {
  const file = queue.shift()!;
  for (const by of importers.get(file) ?? []) {
    if (reached.has(by)) continue;
    reached.set(by, reached.get(file)!);
    queue.push(by);
  }
}
for (const [file, from] of reached) if (TEST.test(file) && file.startsWith("skills/")) ask(file, file === from ? "new or changed" : `imports ${from}`);

/** A test names `file` in a string: its name in quotes, and for a common name the folder it is in too. */
function names(test: string, file: string): boolean {
  const name = basename(file);
  const text = textOf(test);
  if (!text.includes(`"${name}"`) && !text.includes(`'${name}'`) && !text.includes(`/${name}"`) && !text.includes(`/${name}'`)) return false;
  return !COMMON.has(name) || text.includes(basename(dirname(file)));
}
// Started by name: what a changed file reaches, and every other file that changed (a template, a SKILL.md, a YAML).
const byName = new Map<string, string>();
for (const [file, from] of reached) if (!TEST.test(file)) byName.set(file, from);
for (const file of changed) if (!CODE.test(file) && file.startsWith("skills/") && !byName.has(file)) byName.set(file, file);
for (const test of tests) {
  if (asked.has(test)) continue;
  for (const [file, from] of byName) {
    if (!names(test, file)) continue;
    ask(test, file === from ? `names ${file}` : `names ${file}, which uses ${from}`);
    break;
  }
}

const list = [...asked.keys()].sort();
if (flag("--files")) {
  if (whole.length) console.log("skills");
  else for (const test of list) console.log(test);
  process.exit(0);
}

console.log(`Since ${since}: ${changed.length} file(s) changed.`);
if (whole.length) console.log(`The whole suite: ${whole.join(", ")} ${whole.length === 1 ? "is" : "are"} loaded by every test.`);
console.log(`${list.length} test file(s) asked for:`);
for (const test of list) console.log(`  ${test}  (${asked.get(test)})`);

if (flag("--run")) {
  if (whole.length && !flag("--all")) {
    console.log("\nThe change asks for the whole suite; run it with --all when that is wanted.");
    process.exit(2);
  }
  if (!whole.length && !list.length) process.exit(0);
  const run = Bun.spawnSync([process.execPath, "test", ...(whole.length ? ["skills"] : list.map((test) => `./${test}`))], { cwd: root, stdio: ["inherit", "inherit", "inherit"] });
  process.exit(run.exitCode ?? 1);
}
