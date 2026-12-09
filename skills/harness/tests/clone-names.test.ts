// clone-names.test.ts — who a request names, and the order voices are offered in.
// Zero-token: a fixture library shaped like the real one (role variants of one
// person, nicknames in parentheses, a role as display name, shared surnames).

import { describe, expect, test } from "bun:test";
import { buildPeople, cloneNamesOf, displayNameIssue, fold, scanNames } from "../lib/clone-names.ts";
import { selectVoices, voiceGate, voiceQuery } from "../lib/clone-voices.ts";
import { agentXVoices } from "../lib/dispatch-cascade.ts";

const NAMES = [
  { slug: "alex-hormozi", name: "Alex Hormozi" },
  { slug: "naval-ravikant", name: "Naval Ravikant" },
  { slug: "gary-vaynerchuk", name: "Gary Vaynerchuk" },
  { slug: "gary-vee-social", name: "Gary Vaynerchuk" },
  { slug: "brene-brown", name: "Brené Brown" },
  { slug: "icaro-de-carvalho", name: "Icaro de Carvalho" },
  { slug: "icaro-de-carvalho-copy", name: "Ícaro de Carvalho" },
  { slug: "washington-olivetto-cco", name: "Washington Olivetto" },
  { slug: "washington-olivetto-copy", name: "Copywriter Brand" },
  { slug: "washington-olivetto-brand-practice", name: "Washington Olivetto — Brand Practice Lead" },
  { slug: "david-droga-cco", name: "David Droga" },
  { slug: "david-droga-ceo", name: "David Droga" },
  { slug: "stanley-kubrick", name: "stanley-kubrick" },
  { slug: "cole-knaflic", name: "Cole Nussbaumer Knaflic" },
  { slug: "julian-cole-planner", name: "Julian Cole" },
  { slug: "dhh", name: "David Heinemeier Hansson (DHH)" },
  { slug: "mkbhd-creator", name: "Marques Brownlee (MKBHD)" },
  { slug: "cz-changpeng-zhao", name: "Changpeng Zhao (CZ)" },
  { slug: "roy-williams", name: "Roy H. Williams (The Wizard of Ads)" },
  { slug: "rory-sutherland", name: "Rory Sutherland" },
  { slug: "seth-godin", name: "Seth Godin" },
  { slug: "erico-rocha", name: "Erico Rocha" },
  { slug: "erico-rocha-cgo", name: "Erico Rocha" },
  { slug: "melina-rocha", name: "Melina Rocha" },
  { slug: "pedro-sobral", name: "Pedro Sobral" },
  { slug: "pedro-sobral-paid", name: "Pedro Sobral" },
  { slug: "ruy-albuquerque-sobral", name: "Ruy Albuquerque Sobral" },
  { slug: "emmanuel-lubezki", name: "Emmanuel Lubezki (Chivo)" },
  { slug: "simon-carless", name: "Simon Carless" },
  { slug: "yoshua-bengio", name: "Yoshua Bengio" },
];
const people = buildPeople(NAMES);
const personOfSlug = (s: string) => people.find((p) => p.slugs.includes(s))!.key;
const asked = (text: string) => scanNames(text, people).matches.map((m) => personOfSlug(m.slug));
const brief = (req: string, part = "All of it.") => `## Request (verbatim)\n${req}\n\n## Decisions\n- None.\n\n## Your part\n${part}\n`;
const pick = (b: string, extra: Partial<Parameters<typeof selectVoices>[0]> = {}) =>
  selectVoices({ brief: b, names: NAMES, installed: () => true, search: () => [], limit: 3, ...extra });

describe("a person, however the request names them", () => {
  test.each([
    ["in the voice of Yoshua Bengio", "yoshua bengio"],
    ["write an offer in the style of Hormozi", "alex hormozi"],
    ["a Hormozi-style offer for a gym", "alex hormozi"],
    ["an offer in the Hormozi style", "alex hormozi"],
    ["a launch plan, the Olivetto way", "washington olivetto"],
    ["think like Naval about leverage", "naval ravikant"],
    ["a Gary Vee post about content", "gary vaynerchuk"],
    ["copy in the voice of BRENÉ BROWN", "brene brown"],
    ["copy in the voice of Brene Brown", "brene brown"],
    ["an analysis the way Ícaro de Carvalho would do it", "icaro de carvalho"],
    ["a campaign like Olivetto would run it", "washington olivetto"],
    ["a script in the style of Kubrick", "stanley kubrick"],
    ["charts the way Cole Knaflic draws them", "cole nussbaumer knaflic"],
    ["review à la DHH", "david heinemeier hansson"],
    ["a video like MKBHD", "marques brownlee"],
    ["strategy according to CZ", "changpeng zhao"],
    ["an ad by Roy H. Williams", "roy h williams"],
    ["a pitch like Sutherland", "rory sutherland"],
    ["a blog post in the tone of Godin", "seth godin"],
    ["how Érico Rocha would sell it", "erico rocha"],
    ["using Hormozi's value equation", "alex hormozi"],
    ["lighting like Chivo", "emmanuel lubezki"],
  ])("%s", (text, person) => {
    expect(asked(text)).toEqual([person]);
  });

  // Portuguese phrasings: the library and many of its users write in it.
  test.each([
    ["com a voz do Yoshua Bengio", "yoshua bengio"],
    ["texto na voz da BRENÉ BROWN", "brene brown"],
    ["à moda do Godin", "seth godin"],
    ["luz como o Chivo", "emmanuel lubezki"],
  ])("a Portuguese request: %s", (text, person) => {
    expect(asked(text)).toEqual([person]);
  });

  test("a full name never becomes another person's surname match", () => {
    expect(asked("charts the way Cole Nussbaumer Knaflic draws them")).toEqual(["cole nussbaumer knaflic"]);
  });

  test("a surname two people carry is reported, not guessed", () => {
    const scan = scanNames("in the style of Sobral", people);
    expect(scan.matches).toEqual([]);
    expect(scan.ambiguous).toEqual([{ name: "sobral", candidates: expect.arrayContaining(["pedro-sobral", "ruy-albuquerque-sobral"]) }]);
  });

  test("a first name followed by another surname is someone else", () => {
    const scan = scanNames("write in the voice of Simon Sinek about purpose", people);
    expect(scan.matches).toEqual([]);
    expect(scan.unknown).toEqual(["Simon Sinek"]);
  });

  test("names in ordinary requests are not asks", () => {
    for (const text of [
      "Help me with Rafael's store site, in the style of the Apple stores",
      "Build the deck in the Instagram Stories style for the client Pedro",
      "Do what Marcos asked for in the meeting: a sales report by region",
      // A Portuguese sentence whose common nouns are surnames ("rocha", rock).
      "a rocha da estratégia e o porto da logística",
    ]) expect(scanNames(text, people)).toEqual({ matches: [], unknown: [], ambiguous: [] });
  });

  test("a name inside another entity's slug is that entity, not the person", () => {
    const withSherlock = buildPeople([...NAMES, { slug: "sherlock-holmes", name: "Sherlock Holmes" }]);
    expect(scanNames("Run sherlock-holmes-nirvana on these logs", withSherlock).matches).toEqual([]);
    expect(scanNames("Investigate the way Sherlock Holmes would", withSherlock).matches.map((m) => m.slug)).toEqual(["sherlock-holmes"]);
    expect(scanNames("clone sherlock-holmes, please", withSherlock).matches.map((m) => m.slug)).toEqual(["sherlock-holmes"]);
  });

  test("fold drops accents, case and punctuation", () => {
    expect(fold("Brené BROWN's")).toBe("brene brown");
  });
});

describe("the order voices are offered in", () => {
  test("one slug per person, and asks past the limit are reported", () => {
    const s = pick(brief("Ícaro de Carvalho, Érico Rocha, David Droga and Washington Olivetto reviewing the copy"));
    expect(s.voices).toHaveLength(3);
    expect(new Set(s.voices.map((v) => personOfSlug(v.slug))).size).toBe(3);
    expect(s.overflow).toHaveLength(1);
  });

  test("a person whose usual slug is not installed is offered under another of their slugs", () => {
    const s = pick(brief("a campaign the way Washington Olivetto would run it"), { installed: (slug) => slug === "washington-olivetto-copy" });
    expect(s.voices.map((v) => v.slug)).toEqual(["washington-olivetto-copy"]);
    expect(s.missing).toEqual([]);
  });

  test("an ask that names nobody installed is missing, and the search does not stand in", () => {
    const s = pick(brief("a chapter in the voice of Malcolm Gladwell"), { search: () => [{ slug: "simon-carless", display_name: "Simon Carless", coverage: { matched: 5, total: 6 }, below_gate: false } as any] });
    expect(s.voices).toEqual([]);
    expect(s.missing).toEqual(["Malcolm Gladwell"]);
  });

  test("the router's choice comes before the search, and only installed known slugs", () => {
    const search = () => [{ slug: "seth-godin", display_name: "Seth Godin", coverage: { matched: 4, total: 6 }, below_gate: false } as any];
    const s = pick(brief("A sales letter"), { suggested: ["alex-hormozi", "ghost-clone"], search });
    expect(s.how).toBe("suggested");
    expect(s.voices.map((v) => v.slug)).toEqual(["alex-hormozi"]);
  });

  test("the user's ask beats the router's choice", () => {
    const s = pick(brief("in the voice of Naval Ravikant"), { suggested: ["alex-hormozi"] });
    expect(s.voices.map((v) => v.slug)).toEqual(["naval-ravikant"]);
  });

  test("a voice nobody asked for needs two terms and a third of the request", () => {
    expect(voiceGate({ coverage: { matched: 3, total: 16 } } as any)).toBe(false);
    expect(voiceGate({ coverage: { matched: 1, total: 1 } } as any)).toBe(false);
    expect(voiceGate({ coverage: { matched: 3, total: 6 } } as any)).toBe(true);
  });

  test("the search reads this run's part when it says enough, else the request too", () => {
    const long = "The token's tokenomics, the exchange listing strategy and the initial liquidity plan.";
    expect(voiceQuery(brief("Launch the game on Steam and create the token", long))).toBe(long);
    expect(voiceQuery(brief("Launch the game on Steam and create the token", "The token."))).toContain("Launch the game");
  });
});

describe("the generalist's voices", () => {
  const library = { names: NAMES, dirOf: (s: string) => `/clones/${s}` };
  test("agent-x gets the voice the request asks for", () => {
    const v = agentXVoices({ brief: "Write an essay in the voice of Yoshua Bengio", cloneLibrary: library, projectDir: "/p" });
    expect(v.slugs).toEqual(["yoshua-bengio"]);
    expect(v.dirs).toEqual(["/clones/yoshua-bengio"]);
  });
  test("agent-x gets the router's voices, and never a searched one", () => {
    expect(agentXVoices({ brief: "Write an essay about AI", suggestedClones: ["yoshua-bengio"], cloneLibrary: library, projectDir: "/p" }).slugs).toEqual(["yoshua-bengio"]);
    expect(agentXVoices({ brief: "Write an essay about AI", cloneLibrary: library, projectDir: "/p" }).slugs).toEqual([]);
  });
});

describe("aliases and canonical, declared in the manifest", () => {
  test("an alias is recognised like a nickname in parentheses", () => {
    const people = buildPeople([
      { slug: "nayib-bukele", name: "Nayib Bukele", aliases: ["Chivo"] },
      { slug: "gary-vaynerchuk", name: "Gary Vaynerchuk", aliases: ["Gary Vee"] },
    ]);
    expect(scanNames("a speech the way Chivo would give it", people).matches.map((m) => [m.slug, m.via])).toEqual([["nayib-bukele", "nickname"]]);
    expect(scanNames("posts in the Gary Vee style", people).matches.map((m) => m.slug)).toEqual(["gary-vaynerchuk"]);
    // Without the alias the same text names nobody.
    expect(scanNames("a speech the way Chivo would give it", buildPeople([{ slug: "nayib-bukele", name: "Nayib Bukele" }])).matches).toEqual([]);
  });

  test("canonical: true picks the slug a person resolves to, over the inferred one", () => {
    const inferred = buildPeople([{ slug: "david-droga-cco", name: "David Droga" }, { slug: "david-droga-ceo", name: "David Droga" }]);
    expect(inferred[0].canonical).toBe("david-droga-cco");
    expect(inferred[0].canonicalDeclared).toBe(false);
    const declared = buildPeople([{ slug: "david-droga-cco", name: "David Droga" }, { slug: "david-droga-ceo", name: "David Droga", canonical: true }]);
    expect(declared).toHaveLength(1);
    expect(declared[0].canonical).toBe("david-droga-ceo");
    expect(declared[0].canonicalDeclared).toBe(true);
    expect(scanNames("in the voice of David Droga", declared).matches.map((m) => m.slug)).toEqual(["david-droga-ceo"]);
  });

  test("canonical: <slug> files a slug under that slug's person and makes it canonical", () => {
    const people = buildPeople([
      { slug: "erico-rocha", name: "Erico Rocha" },
      { slug: "ignition-launch-strategist", name: "Launch Strategist", canonical: "erico-rocha" },
    ]);
    expect(people).toHaveLength(1);
    expect(people[0].slugs.sort()).toEqual(["erico-rocha", "ignition-launch-strategist"]);
    expect(people[0].canonical).toBe("erico-rocha");
    expect(people[0].canonicalDeclared).toBe(true);
    // A canonical pointing at a slug that is not installed changes nothing.
    const dangling = buildPeople([{ slug: "a-person", name: "A Person", canonical: "not-installed" }]);
    expect(dangling[0].canonical).toBe("a-person");
    expect(dangling[0].canonicalDeclared).toBe(false);
  });

  test("cloneNamesOf carries aliases and canonical from the registry, and drops what is not text", () => {
    expect(cloneNamesOf({
      "nayib-bukele": { display_name: "Nayib Bukele", aliases: ["Chivo", 3, " "], canonical: true },
      "plain": { display_name: "Plain Person", aliases: [], canonical: null },
      "pointer": { canonical: " nayib-bukele " },
    })).toEqual([
      { slug: "nayib-bukele", name: "Nayib Bukele", aliases: ["Chivo"], canonical: true },
      { slug: "plain", name: "Plain Person" },
      { slug: "pointer", name: "pointer", canonical: "nayib-bukele" },
    ]);
  });

  test("displayNameIssue: the slug as a name, and a role with no person", () => {
    expect(displayNameIssue("stanley-kubrick", "stanley-kubrick")).toBe("slug");
    expect(displayNameIssue("washington-olivetto-copy", "Copywriter Brand")).toBe("role");
    expect(displayNameIssue("washington-olivetto-brand-practice", "Washington Olivetto — Brand Practice Lead")).toBeNull();
    expect(displayNameIssue("steve-jobs", "Steve Jobs")).toBeNull();
  });
});

describe("the Jev's rerank, between the router's suggestion and the search", () => {
  const hit = (slug: string) => ({ slug, display_name: slug, score: 1, normalized: 1, coverage: { matched: 9, total: 20 }, below_gate: false }) as any;
  test("a named person or a router suggestion never reaches it; otherwise it decides before the search", () => {
    let calls = 0;
    const rerank = (c: string[]) => { calls++; return { ok: true, slug: c[0] }; };
    const base = { names: NAMES, installed: () => true, search: () => [hit("rory-sutherland"), hit("naval-ravikant")], limit: 3, rerank };
    expect(selectVoices({ ...base, brief: "write in the style of Hormozi" }).how).toBe("asked");
    expect(selectVoices({ ...base, brief: "an offer", suggested: ["naval-ravikant"] }).how).toBe("suggested");
    expect(calls).toBe(0);
    const r = selectVoices({ ...base, brief: "an irresistible offer", rerankCandidates: ["dhh"] });
    expect(calls).toBe(1);
    expect(r).toMatchObject({ how: "rerank", voices: [{ slug: "rory-sutherland" }] });
  });

  test("its pool: the search's hits and the extra candidates, one slot per person, nothing taken or uninstalled", () => {
    let pool: string[] = [];
    selectVoices({
      brief: "x", names: NAMES, installed: (s) => s !== "ghost", search: () => [hit("david-droga-cco"), hit("ghost"), hit("naval-ravikant")], taken: ["naval-ravikant"],
      rerank: (c) => { pool = c; return { ok: true, slug: null }; }, rerankCandidates: ["david-droga-ceo", "dhh"],
    });
    expect(pool).toEqual(["david-droga-cco", "dhh"]);
  });

  test("an answer outside the pool offers nothing; an error falls to the search; a throw too", () => {
    const base = { brief: "x", names: NAMES, installed: () => true, search: () => [hit("rory-sutherland")] };
    expect(selectVoices({ ...base, rerank: () => ({ ok: true, slug: "not-a-candidate" }) })).toMatchObject({ how: "none", voices: [] });
    expect(selectVoices({ ...base, rerank: () => ({ ok: false, slug: null }) })).toMatchObject({ how: "search" });
    expect(selectVoices({ ...base, rerank: () => { throw new Error("x"); } })).toMatchObject({ how: "search" });
  });
});
