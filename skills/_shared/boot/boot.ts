/**
 * boot.ts — runs before every engine program (lib/engine-bun.js names it to Bun).
 *
 * An engine program works in the person's folder, and Bun on its own reads the
 * `.env` and the `bunfig.toml` it finds there. The engine reads neither: what a
 * person configures lives in config.yaml and keys.json, and this puts the part
 * of it a program needs before its first line in place (lib/own-settings.js).
 *
 * What an older version of the engine read from a `.env` is moved there once.
 * Nothing here may stop the command that is starting.
 */
import { applyOwnSettings, hasOldEnv } from "../lib/own-settings.js";

try {
  // A test suite runs programs with the developer's own home: it moves nothing there.
  if (process.env.NODE_ENV !== "test" && hasOldEnv()) await (await import("../lib/move-env.ts")).moveOldEnv();
  applyOwnSettings();
} catch (error) {
  console.error(`warning: your Nirvana settings could not be read (${(error as Error).message})`);
}
