#!/usr/bin/env bun
// ci-test.ts — the CI's test step: run the suite, and give a failed file one
// second run before failing the job.
//
// Why: windows-latest fails tests the other runners pass, for reasons that are
// not bugs of the engine (a slow first sample, a file still held open, a test
// that read the wall clock at the wrong minute). A whole-job rerun costs 20
// minutes and says nothing about which test it was. Here only the files that
// failed run again; a file that passes the second time turns the job green and
// is named as unstable, in the log and in the job summary, so it gets fixed.
// A file that fails twice fails the job, as before.
//
// Only failures the JUnit report attributes to a file are retried. A failure
// it cannot place (an error between tests, or, before Bun 1.5, a file that throws
// while loading) fails the job at once: retrying what we cannot name would hide it.
//
// Usage: bun scripts/ci-test.ts <bun test arguments...>
//   bun scripts/ci-test.ts skills --timeout=30000 --shard=2/3 --timings=scripts/test-durations.json
import { mkdtempSync, readFileSync, appendFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const args = process.argv.slice(2);

/** Run `bun test` with the given arguments, echo its output, and return it with the exit code. */
async function runBunTest(testArgs: string[], junitFile: string): Promise<{ code: number; output: string }> {
  const proc = Bun.spawn([process.execPath, "test", ...testArgs, "--reporter=junit", `--reporter-outfile=${junitFile}`], {
    stdout: "pipe", stderr: "pipe", env: process.env,
  });
  let output = "";
  const pump = async (stream: ReadableStream<Uint8Array>, sink: NodeJS.WriteStream) => {
    const decoder = new TextDecoder();
    for await (const chunk of stream) {
      sink.write(chunk);
      output += decoder.decode(chunk, { stream: true });
    }
  };
  await Promise.all([pump(proc.stdout, process.stdout), pump(proc.stderr, process.stderr)]);
  return { code: await proc.exited, output };
}

/** Files with at least one failure in a Bun JUnit report, and the failures they account for. */
export function failedFiles(junitXml: string): { files: string[]; failures: number } {
  const files: string[] = [];
  let failures = 0;
  for (const m of junitXml.matchAll(/<testsuite\b[^>]*>/g)) {
    const tag = m[0];
    const count = Number(/\bfailures="(\d+)"/.exec(tag)?.[1] ?? 0);
    const file = /\bfile="([^"]+)"/.exec(tag)?.[1] ?? /\bname="([^"]+)"/.exec(tag)?.[1];
    if (count > 0 && file) { files.push(file.replaceAll("\\", "/")); failures += count; }
  }
  return { files: [...new Set(files)], failures };
}

/** The fail count of the run's own summary (" 3 fail"), the last one printed. */
export function summaryFailCount(output: string): number | undefined {
  const all = [...output.matchAll(/^\s*(\d+) fail\s*$/gm)];
  return all.length ? Number(all[all.length - 1]![1]) : undefined;
}

/** The arguments of the second run: the same options, but only the given files. */
export function retryArgs(original: string[], files: string[]): string[] {
  const options = original.filter((a) => a.startsWith("-") && !/^--(shard|timings|update-timings)\b/.test(a));
  return [...options, ...files.map((f) => (f.startsWith("./") || f.startsWith("/") ? f : `./${f}`))];
}

/** Retry only when every failure the summary counts is placed in a file. The report
 *  may count one test twice (a timeout and its hook, measured on macOS in CI), so it
 *  may place more than the summary counts, never fewer. */
export function canRetry(files: string[], placed: number, counted: number | undefined): boolean {
  return files.length > 0 && counted !== undefined && counted <= placed;
}

function note(text: string): void {
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (summary) appendFileSync(summary, text + "\n");
}

if (import.meta.main) {
  const work = mkdtempSync(join(tmpdir(), "nrv-ci-test-"));
  const first = await runBunTest(args, join(work, "first.xml"));
  if (first.code === 0) process.exit(0);

  const report = join(work, "first.xml");
  const { files, failures } = existsSync(report) ? failedFiles(readFileSync(report, "utf8")) : { files: [], failures: 0 };
  const counted = summaryFailCount(first.output);
  if (!canRetry(files, failures, counted)) {
    console.log(`\nci-test: ${counted ?? "?"} failure(s) in the summary, ${failures} placed in a file by the report; not retrying what cannot be named.`);
    process.exit(first.code);
  }

  console.log(`\nci-test: second run of ${files.length} file(s) that failed:\n${files.map((f) => `  ${f}`).join("\n")}\n`);
  const second = await runBunTest(retryArgs(args, files), join(work, "second.xml"));
  if (second.code !== 0) {
    console.log("\nci-test: they failed again, so the failure is real.");
    process.exit(second.code);
  }

  note("### Unstable tests\n\nThese files failed, then passed on a second run. The job is green; the tests still need a fix.\n");
  for (const f of files) {
    console.log(`::warning title=Unstable test::${f} failed, then passed on a second run`);
    note(`- \`${f}\``);
  }
  process.exit(0);
}
