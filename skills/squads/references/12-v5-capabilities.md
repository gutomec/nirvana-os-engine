# v5 capabilities — operational guide

## When to load

Intent: CREATE | MODIFY | VALIDATE when the user mentions "capability",
"declarar capabilities", "adicionar capability", or is creating a v5 squad
from scratch.

## Protocol Reference

`SQUAD_PROTOCOL_V6.md` §22 (Capability Manifest), §22.9 (validation rules).
Schema: `~/.nirvana/skills/_shared/schemas/capability.schema.json`.
Validator: `~/.nirvana/skills/_shared/validators/validators.py` (class `Capability`).
Domain catalog: `~/.nirvana/skills/_shared/catalogs/CAPABILITY_CATALOG_V1.yaml`.

---

## What a capability is

A capability is the harness's **unit of discovery**. It maps a natural
language intent ("create a complete sales funnel") to an invocation point
inside the squad — workflow, task, or agent.

Without `capabilities[]` in `squad.yaml`, the squad remains manually
executable (`nrv run --squad <slug>`) but is **invisible to the harness**. The harness
only routes to squads whose capabilities have well-declared descriptions,
examples, and domains (BM25 indexes that metadata).

### Minimal anatomy

```yaml
capabilities:
  - id: marketing.funnel.create        # dotted, ≥3 segments
    description: >                      # 20-1500 chars, indexed by BM25
      Builds a complete sales funnel, from awareness to closing.
    domains: [marketing, sales]         # 1-5 from CAPABILITY_CATALOG_V1
    invoke:
      type: workflow                    # workflow | task | agent
      ref: workflows/full-funnel-creation.yaml
    examples:                           # ≥1 mandatory
      - "create a complete sales funnel"
      - "build an end-to-end funnel"
```

With this the squad is already discoverable. The following fields are
optional but strongly recommended.

---

## How to declare — full example

A capability shaped like the one in `${SQUADS_DIR}/sales-funnel-masters/squad.yaml`:

```yaml
- id: marketing.funnel.create
  description: >
    Builds a complete sales funnel, from awareness to closing. The output covers
    the funnel architecture, value ladder, page sequence and conversion mechanics.
  domains: [marketing, sales, growth]
  invoke: { type: workflow, ref: workflows/full-funnel-creation.yaml }
  examples:
    - "create a complete sales funnel for a digital product"
    - "build an end-to-end funnel with a lead magnet, VSL and checkout"
    - "design a funnel to scale a B2C SaaS"
  not_for:
    - "one-off isolated copy task (use copy.sales_letter.write)"
    - "pricing calculation only (use sales.pricing.optimize)"
  outputs:
    - name: funnel_blueprint
      type: markdown
      description: Funnel blueprint with stages, copy, pricing and traffic
  fidelity:
    status: experimental
    threshold: 0.85
  score_boost: 1.0
  model_hint: opus
```

Note the pattern: each capability is **self-contained**. The harness makes
the routing decision without needing to open the target workflow.

---

## How to choose domains

Always start from the **canonical catalog** (`CAPABILITY_CATALOG_V1.yaml`).
There are 56 domains organized into 6 groups:

- Marketing & Sales (10): `marketing`, `sales`, `branding`, `copy`, `growth`,
  `performance`, `ads`, `retention`, `lifecycle`, `crm`
- Content & Media (8): `content`, `media`, `video`, `audio`, `image`,
  `social_media`, `podcasting`, `journalism`
- Engineering & Tech (11): `software_engineering`, `frontend`, `backend`,
  `mobile`, `data_engineering`, `devops`, `infra`, `security`, `ml_ops`,
  `ai_research`, `qa`
- Strategy & Ops (7): `strategy`, `product`, `operations`, `analytics`,
  `finance`, `legal`, `hr`
- Knowledge & Education (5): `research`, `education`, `tutoring`,
  `documentation`, `knowledge_management`
- Health, Industry, Other (15): `health`, `wellness`, `nutrition`,
  `fitness`, `agriculture`, `manufacturing`, `logistics`, `realestate`,
  `automotive`, `energy`, `civic`, `nonprofit`, `entertainment`,
  `gaming`, `art`

Use 1 to 5 domains, ordered from most specific to most general.

### When to use `experimental_domains: true`

If the domain you need **is not in the catalog**, declare on the squad:

```yaml
experimental_domains: true
```

…and use the custom domain. The harness applies `score_boost * 0.7` to
break ties against canonical capabilities. Use this only when really
necessary — discussing adding the domain to the catalog is better in the
medium term.

---

## How to connect `invoke` to the workflow/task/agent

Three invocation types:

### Type 1 — workflow (most common)

```yaml
invoke:
  type: workflow
  ref: workflows/full-funnel-creation.yaml
```

The workflow is the set of pre-defined steps. Use when the capability
requires multiple coordinated agents.

### Type 2 — task (when there is a single specific task)

```yaml
invoke:
  type: task
  ref: tasks/analyze-video.md
  agent: video-analyst                  # optional, pins the agent
  inputs_mapping:                       # optional, maps inputs
    video_path: file
```

Use when the capability is "run this task with this agent". Useful for
atomic capabilities.

### Type 3 — agent (no pre-defined task)

```yaml
invoke:
  type: agent
  ref: agents/conversational-pm.md
  prompt_template: "Project conversation: {{user_message}}"
```

Use when the agent decides the flow dynamically. More flexible, less
predictable — only for free-chat / interactive consulting cases.

**Golden rule:** prefer `type: workflow` when the capability has >1 step.
Workflows are auditable, testable, resumable.

---

## How the output is judged: `acceptance[]`

There is no `humanize` field. The writing contract lives in the runtime
memory files (`CLAUDE.md` / `AGENTS.md` / `GEMINI.md`) and enters the context
of every dispatched agent, which writes human prose from the first token. What
a capability declares instead is the contract the judge reads.

```yaml
- id: copy.sales_letter.write
  # ...
  acceptance:
    - id: offer_stated
      description: the letter names the offer, its price and its deadline
      blocking: true
      minimumScore: 0.8
```

**Fallback order**, when `acceptance[]` is absent: the `success_indicators` of
the invoked workflow, then the `## Acceptance Criteria` of the invoked task,
then the generic brief conformance requirement. Declaring it is what turns a
one-line "did it follow the brief" verdict into one judged dimension per
promise the capability made.

---

## Anti-patterns

NEVER:

1. **Capability without `examples[]`** — without NL examples, BM25 does not
   index well. Poor ranking, inconsistent discovery.
2. **Capability invoking another squad** — `invoke.ref` points to
   components of its own squad. Cross-squad is the harness's responsibility.
3. **`description` too short** — the schema rejects <20 chars. But even
   above that, avoid generic descriptions like "does X". Be concrete.
4. **`domains` outside the catalog without `experimental_domains: true`** —
   the validator emits a warning. The harness deranks.
5. **`id` with <3 segments** — the schema rejects it. `marketing.funnel`
   fails, `marketing.funnel.create` passes.
6. **Too many capabilities (>50)** — the schema blocks at 50. If your squad
   has >20 real capabilities, consider splitting into smaller squads.
7. **Reusing the same `id` across multiple squads without coordination** —
   two squads with `marketing.funnel.create` make the harness choose by
   `score_boost` + `fidelity_status`. That is OK and desired, but declare
   `not_for` to differentiate.
8. **`fidelity.status: validated` without `eval_results`** — the
   `validated` status requires evidence (ground-truth eval + results).
   Without it, leave `experimental`.
9. **`tools_required` with runtime-specific names** — use the semantic
   names from `SQUAD_PROTOCOL_V6.md` §10.7 (`read`, `write`, `bash`, `web_search`, etc.). The
   adapter translates to native names.
10. **`estimated_cost_usd`** — leave it out. A squad carries no cost
    estimate; whether a run has a spend ceiling is decided when it runs.

---

## Quality loop when creating a capability

Define success before coding:

1. Write 3-5 NL phrases that must match the capability. Paste into
   `examples[]`.
2. Write 1-2 NL phrases that must NOT match (cite the alternative).
   Paste into `not_for[]`.
3. Run the local BM25 search (once the registry is populated):
   ```bash
   nrv find "<one of your example_briefs>"
   ```
   Verify your capability is the top hit for its own examples.
4. Run the validator:
   ```bash
   bun ~/.nirvana/skills/squads/scripts/validate-squad.ts ${SQUADS_DIR}/<name>
   ```
5. Run the registry rebuild:
   ```bash
   bun ~/.nirvana/skills/squads/scripts/index-squads.ts
   ```

If any step fails, fix and repeat. Do not publish a capability until all
of them pass.

---

## Final checklist (P5)

- [ ] `id` follows regex `^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*){2,}$`
- [ ] `description` ≥20 and ≤1500 chars (`LIMITS.capability_description_max`), concrete
- [ ] `domains[]` 1-5 from the catalog (or `experimental_domains: true`)
- [ ] `invoke` points to an existing file in the squad
- [ ] `examples[]` ≥1, all ≥5 chars
- [ ] `not_for[]` cites an alternative capability when known
- [ ] `fidelity.status` honest (`experimental` by default)
- [ ] `outputs[]` declared with the correct type
- [ ] `acceptance[]` declared, or the invoked task carries acceptance criteria
- [ ] `model_hint` appropriate for the complexity
- [ ] `*squad validate <name>` validation passes
- [ ] Registry rebuild finds the new capability

Without these, the capability technically works — but the harness may
choose a better alternative from another squad. Capability hygiene is the
difference between a discoverable squad and a forgotten one.
