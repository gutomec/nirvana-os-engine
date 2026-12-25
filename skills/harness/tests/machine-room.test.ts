import { describe, expect, test } from "bun:test";
import { machineRoom, MAX_LOAD_PER_CORE, MIN_FREE_PERCENT } from "../lib/machine-room.ts";

describe("room on this computer for one more agent session", () => {
  test("there is room with memory free and the processor not busy", () => {
    expect(machineRoom({ freePercent: () => 60, load: () => 4, cores: () => 10 })).toMatchObject({ room: true, freePercent: 60, loadPerCore: 0.4 });
  });

  test("short memory holds the next one back and says why", () => {
    const room = machineRoom({ freePercent: () => MIN_FREE_PERCENT - 1, load: () => 1, cores: () => 10 });
    expect(room.room).toBe(false);
    expect(room.reason).toContain(`${MIN_FREE_PERCENT - 1}%`);
  });

  test("a busy processor holds it back too", () => {
    const room = machineRoom({ freePercent: () => 70, load: () => (MAX_LOAD_PER_CORE + 1) * 8, cores: () => 8 });
    expect(room.room).toBe(false);
    expect(room.reason).toContain("busy");
  });

  test("memory that cannot be read and a system with no load figure do not hold anything back", () => {
    expect(machineRoom({ freePercent: () => null, load: () => 0, cores: () => 4 }).room).toBe(true);
  });
});
