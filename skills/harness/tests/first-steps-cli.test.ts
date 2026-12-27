// What a person new to `nrv` meets first: `nrv` alone, a mistyped command, a list
// narrowed by words, an empty library, and the commands `nrv find` hands over.
import { describe, expect, test, afterAll } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { spawnBudgetMs } from "./helpers/test-budgets.ts";
import { libraryLine, renderStart, suggestCommands } from "../lib/commands.ts";
import { filterNote, filterWords, matchesWords, emptyLibraryHint } from "../../_shared/lib/list-filter.ts";
import { closestWords } from "../../_shared/lib/closest.ts";
import { requireSpec } from "../../_shared/lib/settings.ts";
import { argvWarnings } from "../scripts/dispatch.ts";
import { nextCommands } from "../scripts/find.ts";
import { emptyLibraryDecision, routerEffort } from "../lib/agentic-router.ts";

const NRV = path.join(import.meta.dir, "..", "..", "..", "bin", "nrv");
const SKILLS = path.join(import.meta.dir, "..", "..");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "nrv-first-steps-"));
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

/** nrv against this checkout, with an empty library of its own. */
function nrv(args: string[], extra: Record<string, string> = {}) {
  return spawnSync("bash", [NRV, ...args], {
    encoding: "utf8",
    env: {
      ...process.env, NIRVANA_SKILLS_DIR: SKILLS, NIRVANA_NO_UPDATE_CHECK: "1", NO_COLOR: "1",
      NIRVANA_HOME: TMP, SQUADS_DIR: path.join(TMP, "squads"), BUSINESSES_DIR: path.join(TMP, "businesses"),
      DNA_LIBRARY: path.join(TMP, "dna"), ...extra,
    },
  });
}

describe("nrv alone and a mistyped command", () => {
  test("nrv alone prints the short start, and nrv help still prints every command", () => {
    const alone = nrv([]);
    expect(alone.status).toBe(0);
    expect(alone.stdout).toContain("START HERE");
    expect(alone.stdout).toContain("nrv help");
    expect(alone.stdout).not.toContain("INSTALL & LIFECYCLE");
    const help = nrv(["help"]);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("USAGE");
    expect(help.stdout).not.toContain("START HERE");
  }, spawnBudgetMs(2));

  test("a mistyped command names the one it most likely meant, and still exits 2", () => {
    const r = nrv(["lst-squads"]);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("unknown subcommand 'lst-squads'");
    expect(r.stderr).toContain("did you mean: nrv list-squads");
  }, spawnBudgetMs(1));

  test("a word near nothing gets no guess", () => {
    const r = nrv(["zzzzqq"]);
    expect(r.status).toBe(2);
    expect(r.stderr).not.toContain("did you mean");
  }, spawnBudgetMs(1));

  test("suggestions: swapped letters, a missing letter, a prefix; never a flag or a dev command", () => {
    expect(suggestCommands("dispach")[0]).toBe("dispatch");
    expect(suggestCommands("doctr")[0]).toBe("doctor");
    expect(suggestCommands("lsit-clones")[0]).toBe("list-clones");
    expect(suggestCommands("--hepl")).toEqual([]);
    expect(suggestCommands("")).toEqual([]);
    expect(suggestCommands("baselin")).not.toContain("baseline");
  });

  test("the short start names only real commands", () => {
    const named = [...renderStart().matchAll(/nrv ([a-z-]+)/g)].map((m) => m[1]!);
    for (const name of named) if (name !== "help") expect(suggestCommands(name)[0]).toBe(name);
  });
});

describe("lists narrowed by words", () => {
  test("every word must be there, in any case and with or without accents", () => {
    const words = filterWords(["Vídeo", "edit"]);
    expect(words).toEqual(["video", "edit"]);
    expect(matchesWords(words, "video-forge", "Edits a VIDEO")).toBe(true);
    expect(matchesWords(words, "video-forge", "Shoots a vídeo")).toBe(false);
    expect(matchesWords([], "anything")).toBe(true);
  });

  test("an empty library says what to do next on stderr, and stdout keeps the total", () => {
    for (const [cmd, kind] of [["list-squads", "squads"], ["list-businesses", "businesses"]] as const) {
      const r = nrv([cmd]);
      expect(r.status).toBe(0);
      expect(r.stdout).toContain(`total: 0 ${kind}`);
      expect(r.stdout).not.toContain("Ways forward");
      expect(r.stderr).toContain(`Your library has no ${kind} yet`);
      expect(r.stderr).toContain("nrv dispatch --agent-x");
    }
    expect(emptyLibraryHint("mind-clones")).toContain("mind-clone of <author>");
  }, spawnBudgetMs(3));

  test("find on an empty library says what to do next, with the request in the command, and no empty lists", () => {
    const home = path.join(TMP, "no-library");
    fs.mkdirSync(home);
    const r = nrv(["find", "a landing page for my bakery"], { NIRVANA_HOME: home, DNA_LIBRARY: path.join(home, "dna") });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("Your library has no businesses or squads yet");
    expect(r.stdout).toContain('nrv dispatch --agent-x "a landing page for my bakery" --exec');
    expect(r.stdout).not.toContain("(none matched)");
  }, spawnBudgetMs(1));

  test("a filter that matches nothing says so, without the empty-library advice", () => {
    const r = nrv(["list-squads", "nothing-here"]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("total: 0 squads");
    expect(r.stdout).toContain("none of the squads has: nothing-here");
    expect(r.stdout).toContain('nrv find "nothing-here"');
    expect(r.stderr).not.toContain("Your library has no");
  }, spawnBudgetMs(1));
});

describe("nrv find hands over the commands", () => {
  const empty = { named: null, businesses: [], squads: [] };
  test("nothing matched: the generalist, with the request quoted for the shell", () => {
    const lines = nextCommands('a "poem" for $5', empty as any).join("\n");
    expect(lines).toContain('nrv dispatch --agent-x "a \\"poem\\" for \\$5" --exec');
  });

  test("a match: --auto first, then the best business, or the named target", () => {
    const s = { named: null, businesses: [{ slug: "studio-a", card: "", coverage: "2/3" }], squads: [] };
    const lines = nextCommands("a landing page", s as any);
    expect(lines[1]).toContain('nrv dispatch --auto "a landing page" --exec');
    expect(lines[2]).toContain('nrv dispatch --business=studio-a "a landing page" --exec');
    expect(lines[2]).toContain("the best match by words");
    const named = nextCommands("x", { ...s, named: { kind: "squad", slug: "copy-squad" } } as any);
    expect(named[2]).toContain("--squad=copy-squad");
    const squadOnly = nextCommands("x", { named: null, businesses: [], squads: [{ slug: "sq", capability: "write", card: "", coverage: "1/1" }] } as any);
    expect(squadOnly[2]).toContain("--squad=sq:write");
  });
});

describe("the short start says what the library holds", () => {
  test("with entries: the three counts; empty: that the work still runs on the generalist", () => {
    expect(libraryLine({ businesses: 2, squads: 5, mindClones: 0 })).toBe("Your library: 2 businesses · 5 squads · 0 mind-clones");
    expect(libraryLine({ businesses: 0, squads: 0, mindClones: 0 })).toContain("work still runs, on the generalist");
    expect(renderStart({ businesses: 1, squads: 1, mindClones: 1 }).split("\n")[1]).toBe("Your library: 1 business · 1 squad · 1 mind-clone");
    expect(renderStart().split("\n")[1]).toBe("");
  });
});

describe("a word one letter off says what it meant", () => {
  test("closestWords: a swap or a missing letter is found, a word far from all is not", () => {
    expect(closestWords("exce", ["exec", "auto", "agent-x"])).toEqual(["exec"]);
    expect(closestWords("lst-squads", ["list-squads", "list-clones"])).toEqual(["list-squads"]);
    expect(closestWords("zzzzqq", ["exec", "auto"])).toEqual([]);
  });
  test("a mistyped setting key names the key it meant", () => {
    expect(() => requireSpec("routing.efort")).toThrow(/did you mean routing\.effort\?/);
  });
  test("a mistyped dispatch flag names the flag it meant; one far from all stays plain", () => {
    expect(argvWarnings(["--agent-x", "brief", "--exce"], 1)).toEqual(["unknown flag(s) ignored: --exce (did you mean --exec?)"]);
    expect(argvWarnings(["--agent-x", "brief", "--zzzzqq"], 1)).toEqual(["unknown flag(s) ignored: --zzzzqq"]);
  });
  test("a narrowed list with nothing in it points to find, which looks by what an entry does", () => {
    expect(filterNote(["video", "edit"], "squads", 0)).toContain('nrv find "video edit"');
    expect(filterNote(["video"], "squads", 3)).toContain("only the squads with: video");
  });
});

describe("an empty library skips the router", () => {
  const dir = fs.mkdtempSync(path.join(TMP, "registries-"));
  const file = (name: string, body: unknown) => {
    const at = path.join(dir, name);
    fs.writeFileSync(at, JSON.stringify(body));
    return at;
  };
  test("no business and no squad: a no_match decision with no call, so the generalist takes it", () => {
    const d = emptyLibraryDecision({ businessesRegistry: file("b0.json", { businesses: {} }), squadsRegistry: file("s0.json", { squads: {} }) });
    expect(d?.ok).toBe(true);
    expect(d?.kind).toBe("no_match");
    expect(d?.cost_usd).toBe(0);
  });
  test("one squad, or a registry missing or unreadable: the router is called", () => {
    expect(emptyLibraryDecision({ businessesRegistry: file("b1.json", { businesses: {} }), squadsRegistry: file("s1.json", { squads: { copy: {} } }) })).toBeNull();
    expect(emptyLibraryDecision({ businessesRegistry: path.join(dir, "missing.json"), squadsRegistry: file("s2.json", { squads: {} }) })).toBeNull();
    fs.writeFileSync(path.join(dir, "broken.json"), "{not json");
    expect(emptyLibraryDecision({ businessesRegistry: path.join(dir, "broken.json"), squadsRegistry: file("s3.json", { squads: {} }) })).toBeNull();
  });
});

describe("the router's effort", () => {
  const was = process.env.NIRVANA_ROUTING_EFFORT;
  afterAll(() => { if (was === undefined) delete process.env.NIRVANA_ROUTING_EFFORT; else process.env.NIRVANA_ROUTING_EFFORT = was; });

  test("auto: low for a short request, medium for a long one or one in several parts", () => {
    process.env.NIRVANA_ROUTING_EFFORT = "auto";
    expect(routerEffort("Write a two-line poem about the sea.")).toEqual({ effort: "low" });
    expect(routerEffort("x".repeat(1600))).toEqual({ effort: "medium" });
    expect(routerEffort("Launch:\n- a site\n- a video\n- three posts\n- an email")).toEqual({ effort: "medium" });
  });

  test("a level set is passed as is; inherit passes none, so the session's applies", () => {
    process.env.NIRVANA_ROUTING_EFFORT = "high";
    expect(routerEffort("short")).toEqual({ effort: "high" });
    process.env.NIRVANA_ROUTING_EFFORT = "inherit";
    expect(routerEffort("short")).toEqual({});
  });
});

describe("asking one mind-clone, and words that find nothing", () => {
  const dna = path.join(TMP, "clones");
  const clone = (slug: string, name: string) => {
    fs.mkdirSync(path.join(dna, slug, "agent"), { recursive: true });
    fs.writeFileSync(path.join(dna, slug, "MANIFEST.yaml"), `slug: ${slug}\ndisplay_name: "${name}"\ncategory: "marketing"\n`);
    fs.writeFileSync(path.join(dna, slug, "agent", "AGENT.md"), `You speak as ${name}.\n`);
  };
  clone("ana-prado", "Ana Prado");
  clone("rui-prado", "Rui Prado");
  const env = { DNA_LIBRARY: dna, TMPDIR: TMP, TEMP: TMP, TMP };

  test("the clone is read from the library the person set, and its prompt goes to a file with how to be answered", () => {
    const old = path.join(TMP, "nirvana-ask", "ana-prado-1.md");
    fs.mkdirSync(path.dirname(old), { recursive: true });
    fs.writeFileSync(old, "of another day");
    fs.utimesSync(old, new Date(0), new Date(0));
    const r = nrv(["ask", "ana-prado", "Is it good?"], env);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("Ana Prado");
    expect(r.stdout).toContain('nrv ask ana-prado "Is it good?" --answer');
    const kept = fs.readdirSync(path.dirname(old));
    expect(kept).toHaveLength(1);
    expect(kept[0]).not.toBe("ana-prado-1.md");
    expect(fs.readFileSync(path.join(path.dirname(old), kept[0]!), "utf8")).toContain("You speak as Ana Prado.");
  }, spawnBudgetMs(1));

  test("a name that is not there, or is a part of one, names the ones it may mean; a path is never read as a name", () => {
    const part = nrv(["ask", "prado"], env);
    expect(part.status).toBe(1);
    expect(part.stderr).toContain("nrv ask ana-prado");
    expect(part.stderr).toContain("nrv ask rui-prado");
    expect(nrv(["ask", "Ana Prdo"], env).stderr).toContain("did you mean: nrv ask ana-prado");
    expect(nrv(["ask", "../clones/ana-prado"], env).status).toBe(1);
    expect(nrv(["ask", "ana-prado"]).stderr).toContain("no mind-clones yet");
  }, spawnBudgetMs(4));

  test("--answer needs a question, and starts nothing without one", () => {
    const r = nrv(["ask", "ana-prado", "--answer"], env);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('nrv ask ana-prado "<question>" --answer');
  }, spawnBudgetMs(1));

  test("find with no request says what it answers; search says when nothing was found, and what to try", () => {
    const find = nrv(["find"]);
    expect(find.status).not.toBe(0);
    expect(find.stderr).toContain('Usage: nrv find "<what you need>"');
    const none = nrv(["search", "zzqqkk"], env);
    expect(none.status).toBe(0);
    expect(none.stdout).toContain("nothing found");
    expect(none.stdout).toContain("nrv find");
    const one = nrv(["search", "ana", "--kind=mind-clone"], env);
    expect(one.stdout).toContain("1 match");
    const empty = path.join(TMP, "empty");
    fs.mkdirSync(empty);
    expect(nrv(["search", "zzqqkk"], { NIRVANA_HOME: empty, DNA_LIBRARY: path.join(empty, "dna") }).stdout).toContain("Your library has no squads yet");
  }, spawnBudgetMs(4));
});

describe("nrv doctor", () => {
  test("says first whether work can be done, then only what needs a hand, and counts the rest; --all has every line", () => {
    const short = nrv(["doctor"]);
    const lines = short.stdout.split("\n").filter((line) => line.trim());
    expect(lines[0]).toContain("Nirvana-OS Doctor");
    expect(lines[1]).toMatch(/Ready to work, on |Not ready to work: \d+ thing|Installed, with no AI program/);
    expect(lines[2]).toMatch(/\d+ checks · \d+ pass · \d+ warn · \d+ fail/);
    expect(short.stdout).toContain("  FINE\n");
    expect(short.stdout).toMatch(/config \d+/);
    expect(short.stdout).toContain("nrv doctor --all shows every line");
    // One line per setting is the report's, not the answer's.
    expect(short.stdout).not.toContain("routing.mode");
    expect(lines.length).toBeLessThan(40);
    const whole = nrv(["doctor", "--all"]);
    expect(whole.stdout).toContain("routing.mode");
    expect(whole.stdout).not.toContain("  FINE\n");
    expect(whole.status).toBe(short.status);
    // A script reads the same as before: --json has every check.
    const total = Number(/(\d+) checks/.exec(short.stdout)![1]);
    expect((JSON.parse(nrv(["doctor", "--json"]).stdout) as { checks: unknown[] }).checks.length).toBe(total);
  }, spawnBudgetMs(4));
});
