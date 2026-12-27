// The library's lists (`/api/squads`, `/api/businesses`, `/api/mind-clones`) carry what a reader shows of each entry:
// its line, and for a mind-clone its name, area and tags. They come from the index, so a page that lists hundreds of
// entries opens none of their records. An entry the index does not have yet is still listed, without them.
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { makeTempRoot, removeDir } from "./helpers/temp-dirs.ts";
import { KERNEL_BUDGET_MS } from "./helpers/test-budgets.ts";

const home = makeTempRoot("nrv-library-cards-");
const project = path.join(home, "work");
const squads = path.join(home, "squads");
const businesses = path.join(home, "businesses");
const dna = path.join(businesses, "_library", "dna");
const write = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const squad = (slug: string, about: string) => {
  write(path.join(squads, slug, "agents", "closer.md"), "# closer\n");
  write(
    path.join(squads, slug, "squad.yaml"),
    `name: ${slug}\nversion: 1.0.0\nprotocol: "5.0"\ndescription: ${about}\nexperimental_domains: true\ncomponents:\n  agents: [closer.md]\n  tasks: []\n  workflows: []\ncapabilities:\n  - id: finance.close.execute\n    description: Close the month.\n    domains: [finance]\n    produces: [report]\n    examples: ["close the month"]\n    invoke:\n      type: agent\n      ref: closer\n`,
  );
};

const harness = path.resolve(import.meta.dir, "..");
const env = {
  ...process.env,
  NIRVANA_SKILLS_DIR: path.resolve(harness, ".."), CLAUDE_SKILLS_DIR: path.resolve(harness, ".."),
  HOME: home, USERPROFILE: home, NIRVANA_HOME: path.join(home, ".nirvana"), NIRVANA_PROJECT_ROOT: project,
  SQUADS_DIR: squads, BUSINESSES_DIR: businesses, DNA_LIBRARY: dna,
  HARNESS_LOGS_DIR: path.join(home, "logs"), MAESTRO_LOGS_DIR: path.join(home, "maestro"),
};
const bun = (...args: string[]) => {
  const run = spawnSync(process.execPath, args, { cwd: project, env, encoding: "utf8", timeout: KERNEL_BUDGET_MS });
  if (run.status !== 0) throw new Error(run.stderr || run.stdout);
  return run.stdout;
};
const lists = () => {
  const code = `const { startServer } = await import(${JSON.stringify(path.join(harness, "lib", "glance", "server.ts"))});
const server = await startServer({ port: 0, open: false, idleMin: 1, allowActions: false, theme: "apple" });
const read = async name => (await fetch("http://127.0.0.1:" + server.port + "/api/" + name)).json();
console.log("LISTS" + JSON.stringify({ ...(await read("squads")), ...(await read("businesses")), ...(await read("mind-clones")) }));
process.exit(0);`;
  return JSON.parse(bun("-e", code).split("LISTS")[1]!);
};

afterAll(() => removeDir(home));

describe("the library's lists say what each entry is for", () => {
  test("from the index, with an entry newer than it still listed", () => {
    write(path.join(project, ".nirvana", "project.yaml"), '{"schema_version":"nirvana.project/v1alpha1","project_id":"prj_cards","display_name":"work","lifecycle":"active","scope":"global"}');
    squad("ledger", `Closes the month. ${"It states the total. ".repeat(40)}`);
    const studio = path.join(businesses, "acme-studio");
    write(path.join(studio, "business.yaml"), 'name: acme-studio\nversion: 1.0.0\nprotocol: "2.0"\ndescription: A small studio that writes and designs launch pages for shops.\ndomains: [copywriting]\nruntime_requirements:\n  minimum: [{ runtime: claude-code, version: ">=1.0.0" }]\n');
    write(path.join(studio, "org-chart.yaml"), "chart:\n  - employee: ceo\n    reports: []\n    direct_reports: []\n");
    write(path.join(studio, "employees", "ceo.md"), "---\nname: ceo\nrole: Chief executive\ndescription: Receives every brief and answers for what the studio delivers.\nis_brief_intake: true\n---\n\nRuns it.\n");
    write(
      path.join(dna, "ada-lovelace", "MANIFEST.yaml"),
      'manifest:\n  name: ada-lovelace\n  display_name: "Ada Lovelace"\n  category: writing\n  tags: [machines, prose]\nrouting:\n  one_liner: "Explains machines in plain prose."\n',
    );
    write(path.join(dna, "ada-lovelace", "agent", "AGENT.md"), "---\nname: ada-lovelace\n---\n\n# Ada Lovelace\n");
    bun(path.join(harness, "scripts", "index.ts"));
    squad("newcomer", "Not indexed yet.");

    const found = lists();
    const of = (list: any[], slug: string) => list.find(item => item.slug === slug);
    const ledger = of(found.squads, "ledger");
    expect(ledger.description).toStartWith("Closes the month. It states the total.");
    // The first 400 characters and the mark that there is more.
    expect(ledger.description).toHaveLength(401);
    expect(of(found.businesses, "acme-studio").description).toBe("A small studio that writes and designs launch pages for shops.");
    expect(of(found.mind_clones, "ada-lovelace")).toMatchObject({ display_name: "Ada Lovelace", one_liner: "Explains machines in plain prose." });
    expect(of(found.squads, "newcomer").slug).toBe("newcomer");
    expect(of(found.squads, "newcomer").description).toBeUndefined();
  }, KERNEL_BUDGET_MS * 3);
});
