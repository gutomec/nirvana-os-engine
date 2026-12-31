/**
 * engine-bun.js — how the engine starts one of its own programs.
 *
 * Bun reads the `.env` and the `bunfig.toml` of the folder a program runs in,
 * and an engine program runs in the person's folder. Every start of an engine
 * program carries these arguments first, so neither file is read, and
 * boot/boot.ts runs before it. scripts/check-engine-bun.ts holds the rule.
 *
 * They go only to the engine's own programs. A person's program (`bun test` of
 * a project, an agent's shell) starts as it always did, with its own files.
 *
 * --env-file and --config, not --no-env-file: every version of Bun the engine
 * ran on takes them.
 */

'use strict';

const path = require('path');

const BOOT = path.join(__dirname, '..', 'boot');

const argsOf = (boot) => [
  `--env-file=${path.join(boot, 'no-env.txt')}`,
  `--config=${path.join(boot, 'bunfig.toml')}`,
  `--preload=${path.join(boot, 'boot.ts')}`,
];

/** Bun's own arguments, before the program: `[process.execPath, ...ENGINE_BUN_ARGS, script]`. */
const ENGINE_BUN_ARGS = argsOf(BOOT);

/** The same as the beginning of a command line, for a hook or a shell: each part in double quotes.
 *  `boot` is another copy's folder, for a line that stays written after this copy is gone. */
function engineBunCommand(bun = process.execPath, boot = BOOT) {
  return [bun, ...argsOf(boot)].map((part) => (part === 'bun' ? part : `"${part}"`)).join(' ');
}

module.exports = { ENGINE_BUN_ARGS, engineBunCommand };
