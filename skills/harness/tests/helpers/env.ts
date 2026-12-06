// env.ts — put process.env back the way a test found it.
//
// `process.env = { ...saved }` reads the same and is not. The object Bun gives
// a process is tied to the runtime; a plain object put in its place is not, and
// every test file that runs after it in the same `bun test` process inherits
// the plain one. Measured 2026-12-06 on Bun 1.4.5: from then on, setting TZ no
// longer changed the time zone, so schedule-time.test.ts counted New York's
// clock change in São Paulo's time and failed only when the whole suite ran.
// Change the keys, never the object.
export function restoreEnv(saved: NodeJS.ProcessEnv): void {
  for (const key of Object.keys(process.env)) {
    if (!(key in saved)) delete process.env[key];
  }
  for (const [key, value] of Object.entries(saved)) {
    if (value !== undefined) process.env[key] = value;
  }
}
