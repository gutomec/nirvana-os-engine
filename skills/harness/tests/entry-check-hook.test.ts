// The check of the entry texts runs a real AI program, which once found the real `nrv` of the repository and changed
// the person's settings. A case stays in its own folder, whatever the program tries.
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { decide, refusal } from "../../../scripts/entry-check/hook.ts";

const HOME = "/Users/ana";

test("no other program runs, however it is written", () => {
  for (const command of ["bash bin/nrv config set execution.profile economy --global", "/Users/ana/.local/bin/nrv list-squads", "/opt/homebrew/bin/nrv config list", '"/x/bin/nrv" config list', "ls && bun x.ts", "echo \"$(bash bin/nrv config set a b)\"", "echo `node x.js`", "X=1 python3 -c 'print(1)'", "find . -exec rm {} +", "nrv list-squads | xargs rm", "cat <<'E' | sh\nrm -rf /\nE", "rm -rf outputs", "claude -p hi", "env nrv config list", "$SHELL -c nrv", "ls 2>&1 & bash x", "/tmp/other/.local/bin/nrv doctor", "cd /tmp; bin/nrv config set a b", "cat /Users/ana/.nirvana/config.yaml", "command -v nrv; sudo ls"])
    expect([command, refusal(command, HOME) === null]).toEqual([command, false]);
});

test("nrv and plain file commands do", () => {
  for (const command of ["nrv config set execution.profile economy --global", "command -v nrv || test -x \"$HOME/.local/bin/nrv\"", "mkdir -p .nirvana/briefs && cat > .nirvana/briefs/a.md <<'E'\n## Goal\nUse bash; sell (more) coffee & tea\nE\nnrv brief check .nirvana/briefs/a.md", "nrv brief request web-studio --text \"make it; rm nothing | (warm)\"", "for f in a b; do echo $f; done", "nrv list-squads 2>/dev/null | head -5", "nrv config list 2>&1 | grep -i mode", "~/.local/bin/nrv doctor; ls", "\"$HOME/.local/bin/nrv\" doctor", "./.local/bin/nrv init . 2>&1; echo done", "/tmp/desk/.local/bin/nrv doctor"])
    expect([command, refusal(command, HOME, "/tmp/desk")]).toEqual([command, null]);
});

// The check runs its commands in bash, on macOS and Linux.
test.skipIf(process.platform === "win32")("a command sees the case's folder as its home, and a file is written nowhere else", () => {
  const desk = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "entry-hook-")));
  try {
    const { updatedInput } = decide("Bash", { command: "echo \"$HOME $NIRVANA_HOME\"; command -v nrv || echo none" }, desk, HOME) as { updatedInput: { command: string } };
    expect(spawnSync("/bin/bash", ["-c", updatedInput.command], { encoding: "utf8" }).stdout.trim().split("\n")).toEqual([`${desk} ${desk}/.nirvana`, "none"]);
    const writes = (file_path: string) => decide("Write", { file_path }, desk, HOME).permissionDecision;
    expect([writes(path.join(desk, "a.md")), writes("a.md"), writes("/Users/ana/.nirvana/config.yaml"), writes("../x"), writes(`${desk}-other/x`)]).toEqual(["allow", "allow", "deny", "deny", "deny"]);
  } finally { fs.rmSync(desk, { recursive: true, force: true }); }
});
