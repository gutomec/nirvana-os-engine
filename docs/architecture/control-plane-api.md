# Control plane API

## 1. Principles

CLI, Glance and `nrv serve` are adapters of the same application services. What an agent dispatched by `nrv serve` can reach of the server's environment and files, and what never leaves in a response, is in [Running `nrv serve` with secrets](serve-hardening.md). A run in progress is ended with `DELETE /v1/jobs/<trace>`, which sends SIGTERM and returns the envelope in the `cancelled` state, with `signalled` saying whether a process was actually reached; cancelling a finished run is a no-op. Proposed HTTP base: `/api/v1`. Every write requires `Idempotency-Key`; a concurrent update uses `If-Match`; an error uses `application/problem+json` and includes `correlation_id`.

## 2. Internal services

```ts
interface ProjectService {
  planCreate(input: CreateProjectInput): Promise<ProjectPlan>;
  create(input: CreateProjectInput, command: CommandContext): Promise<Project>;
  planAdoption(input: AdoptProjectInput): Promise<ProjectPlan>;
  adopt(input: AdoptProjectInput, command: CommandContext): Promise<Project>;
  inspect(projectId: string): Promise<ProjectInspection>;
}

interface RunService {
  submit(input: SubmitRunInput, command: CommandContext): Promise<RunReceipt>;
  followup(runId: string, message: AgentMessage, command: CommandContext): Promise<Receipt>;
  steer(runId: string, message: AgentMessage, command: CommandContext): Promise<Receipt | Unsupported>;
  cancel(runId: string, command: CommandContext): Promise<Receipt>;
  retry(runId: string, command: CommandContext): Promise<RunReceipt>;
}

interface RuntimeProvider {
  descriptor(): Promise<RuntimeDescriptor>;
  probe(request: ProbeRequest): Promise<ProbeEvidence>;
  prepare(request: CreateAgentRequest, scope: ExecutionScope): Promise<PreparedAgent>;
  resume(request: ResumeAgentRequest, scope: ExecutionScope): Promise<AgentHandle>;
}
```

## 3. Routes

| Method and route | Result |
|---|---|
| `POST /projects/plan` | Preview without side effects |
| `POST /projects` | Project created by the ProjectService |
| `POST /projects:adopt` | Legacy project adopted |
| `GET /projects/{id}` | Project projection |
| `POST /projects/{id}:inspect` | Diagnosis without mutation |
| `POST /projects/{id}:archive` | Logical archiving |
| `POST /projects/{id}/conversations` | Persistent Conversation |
| `GET /conversations/{id}` | Conversation with `messages`, `session` (`session_id`, `session_runtime`, `resume_command`) and `active_turn` |
| `POST /conversations/{id}/messages` | A Message and, by default (`mode: "turn"`), a maestro turn (`202` with `turn`, `session` and `events_url`; `200` with `turn.state: "unavailable"` when nothing runs); with `mode: "run"`, the eventual Run (`202` when the Run entered the execution queue) |
| `GET /conversations/{id}/turns/{turn}` | Maestro turn (`state`, `session_id`, `cost_usd`, `result_message_id`, `runs`) |
| `GET /conversations/{id}/turns/{turn}/events` | Turn SSE (`tok`, `tool`, `run`, `done`), resumable through `Last-Event-ID` |
| `POST /conversations/{id}/turns/{turn}:cancel` | `SIGTERM` to the turn's process group; `202` with `cancelling` or `cancelled` |
| `POST /conversations/{id}:fork` | Conversation with ancestry |
| `GET /runs/{id}` | Run projection, with `route` (source and reason for the target); a Message routed through the queue gets `target` and `route` in `x_run_route_resolved`, and has no `route` while the router decides |
| `GET /runs/{id}/gauntlet` | Projection of the Run's Gauntlet, candidates and scorecards |
| `GET /runs/{id}/multi-target` | Projection of the multi-target coordinator rebuilt from the journal (`projection: null` without a snapshot) |
| `POST /runs/{id}:followup` | Next interaction |
| `POST /runs/{id}:steer` | Intervention at the safe point |
| `POST /runs/{id}:cancel` | Idempotent cancellation |
| `POST /runs/{id}:retry` | New Run linked to the previous one |
| `POST /runs/{id}:revise` | Gate-driven revision |
| `GET /runs/{id}/artifacts` | Artifact manifests |
| `POST /approvals/{id}:decide` | Authorized decision |
| `GET /projects/{id}/events` | Paginated journal |
| `GET /projects/{id}/stream` | SSE resumable by sequence |
| `GET /settings?project_id={id}` | Schema of the engine settings with effective value, source and `locked` per key |
| `PUT /settings/{key}` | Writes `{ value, scope }` to the scope's file (project or global) |
| `DELETE /settings/{key}?scope=` | Removes the key from the scope's file; the next layer takes effect |
| `GET /verify/{kind}/{slug}` | The entity's admission report (`nirvana.verify-report/v1`); read-only, in a child process with a wall-clock ceiling |

## 4. Stream

SSE uses `id: <sequence>`. The client sends `Last-Event-ID`. The server replays from the next sequence. Heartbeats do not enter the journal. If the cursor precedes retention, the API answers with a checkpoint and a verifiable initial cursor.

## 4.1. Message execution

By default (`mode: "turn"`) a Message in an adopted project is a maestro turn. The project's runtime runs headless at the project root with the conversation's session (`session_id` and `session_runtime` persisted in `conversations`), events arrive through the turn's SSE, the answer is written once as `assistant`, and the cost goes to the audit as `cost_emission`. A second Message in the same conversation waits in the queue. Details in [The maestro turn](glance-execution.md#the-maestros-turn) and [Maestro sessions](maestro-sessions.md). With `mode: "run"`, what follows applies.

A Message in an adopted project prepares a Run with `policySnapshotRef: gauntlet-light-canary` and hands it to the Glance queue; the `202` receipt is immediate and never waits for the router. The text can name the target at the start, `use business <slug>:` or `use squad <slug>:`, and then the Run is born typed, with `route: { source: "explicit", rationale }` in the `run.prepared` payload, in the `GET /runs/{id}` projection and in the receipt. Without that, the Run is born as `agent-x` with no `route`, and the queue asks the agentic router before starting the child: the target is the business it points to, otherwise the single squad it points to, otherwise `agent-x`. The decision enters the journal as `x_run_route_resolved` with `target` and `route: { source: "router" | "fallback", rationale }`, and `GET /runs/{id}` starts showing them. When the router returns `no_match`, the Run ends `rolled_back` (`reason: no_dispatchable_target`) without executing, and the conversation receives an `assistant` message (with `run_id`) carrying the router's reason and how to request work or name the target. When the router fails and `routing.on_router_failure=fail`, the Run ends `rolled_back` (`reason: router_failed`), also after the receipt. `POST /runs/{id}:cancel` during resolution interrupts the router and reverts the Run (`cancelled_before_execution`). The full rule is in [Message routing](glance-execution.md#message-routing). With a runner configured, the Run runs in a `dispatch.ts` child process with `--run-id`, and the timeline (`glance.child_started`, Gauntlet events, `glance.child_exited`) arrives through the stream. `POST /runs/{id}:cancel` kills the child and completes `cancelling → cancelled`. Details, recovery after a restart and environment variables are in [Execution in Glance](glance-execution.md).

## 4.2. Settings

The three `settings` routes are adapters of the configuration core (`skills/_shared/lib/settings.ts`), with no precedence logic of their own. The project layer is the root the server serves, the same one the execution runner pins in children, so what the API shows is what the next child receives. `GET` answers `{ schema, values, files, allow_actions }`: `schema` is `settingInfo` for each key, and `values[key]` carries `value`, `source` (`env`, `project`, `global`, `engine-default`, `default`), `path`, `variable`, `raw` and `locked` (`true` when the source is a variable). `project_id`, when sent, must name the adopted project the server serves; any other id is `404`.

`PUT` and `DELETE` go through the authorization of every `/api/v1` write: `403` without actions (`--read-only`) or with a foreign `Origin`, `400` without `Idempotency-Key`. After that, the codes follow the core's `SettingsError`:

| Situation | Code |
|---|---|
| key outside the schema | `404` |
| value the schema refuses, scope the key does not accept, body without `value`, or invalid `scope` | `400`, with the schema's message in `detail` |
| key pinned by a variable in the server's environment (`locked`) | `409`, naming the variable and the value |
| configuration file the resolver cannot read | `409`, naming the file (also on `GET`) |
| same `Idempotency-Key` with the same body | the same response, with no second write and no second audit |
| same `Idempotency-Key` with a different body | `409` |

A successful write answers `{ key, scope, path, from, to, changed, effective }`, where `effective` is the key's resolution after the write (the value in force may still come from a higher layer). Each write that changes a file records `x_settings_changed { key, scope, path, from, to, actor: "glance" }` in the project audit. The panel that consumes these routes is in [Settings in Glance](glance-settings.md).

## 4.3. Admission gate

`GET /api/v1/verify/{kind}/{slug}` answers with the `nrv validate` report for a squad, a business or a mind-clone. `kind` is `squad`, `business` or `mind-clone`; any other value does not match the route and is `404`.

The route **does not run on the event loop**. It starts a child process (`nrv validate <kind> <slug> --json --no-retrieval`) with a wall-clock ceiling (`NIRVANA_GLANCE_VERIFY_TIMEOUT_MS`, default 20 s). The cockpit answers every panel from a single thread, and a verify is tens of milliseconds of synchronous I/O per entity: without the child, one slow entity would freeze every other panel while it ran.

| Situation | Code |
|---|---|
| report ready | `200` with `nirvana.verify-report/v1` |
| entity the gate cannot find (exit 64) | `404` |
| method other than `GET` | `405` |
| the child did not finish within the ceiling | `504`, naming the ceiling; the server keeps answering |
| the gate died without a report | `502`, with the error output in `detail` |

It is **read-only**: no `--fix`, no `--record`, and with the self-recovery axis turned off (it is the only one that needs the BM25 index). Repair is a separate action, `POST /api/actions/verify-fix` with `{ kind, slug }`, declared `mutating: true` and confirmed in the panel before it leaves the browser; it runs `nrv validate <kind> <slug> --fix`, which has backup and automatic rollback. A `kind` or `slug` the action does not recognize is `400`, before any spawn.

## 5. Security

- Loopback uses an ephemeral token and an `HttpOnly`, `SameSite=Strict` cookie.
- Remote access requires TLS, revocable authentication, CSRF protection and a strict Origin.
- The browser never sends an executable or arbitrary shell.
- API paths are IDs or relative, never absolute.
- Artifact HTML opens in an isolated, sandboxed origin.
- Permissions are capabilities such as `project.create`, `run.dispatch`, `run.cancel`, `tool.execute.shell` and `approval.decide.security`.
- Every authorization records policy ID, version and decision.

## 6. Glance

The cockpit has three areas: Projects and Conversations; chat and artifacts; and a Run inspector with timeline, DAG, lineage, agents, costs, approvals and gates. All of them are projections. The UI shows the organization before the infrastructure: business, employee, squad, capability, workflow, task, mind-clone, agent, runtime, model and tools.
