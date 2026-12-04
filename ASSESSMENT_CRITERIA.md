# What makes a good DeepSeek Harness plugin

This document defines the criteria `dsh-plugin-eval` uses to assess a DSH plugin bundle. It is written for
plugin authors (what to aim for) and reviewers (what to check). Each criterion says how it is checked, so a
report can show exactly which evidence a verdict rests on.

The criteria target **DSH `0.2.x`**. Where a criterion restates a DSH runtime contract, the source is the
installed `@deepseek-ai/*` packages of DSH `0.2.2-rc.5` (named in the criterion). Numeric thresholds are
starting defaults chosen for this tool, not DSH rules; a plugin's `plugin-eval.yml` may tighten or relax
them, and the report shows the values used.

## A good plugin, in one paragraph

It installs and loads cleanly into any profile whose DSH version it claims to support. It leaves nothing
behind when unloaded. Every tool passes the real DSH tool pipeline, rejects bad input with a message the
model can act on, stops when cancelled, and returns output small enough to be useful. Anything that changes
the user's machine or data is behind DSH approval and fails closed. Its state lives where it can be
isolated, and nothing it writes contains secrets. A model given only the tool descriptions picks the right
tool and finishes realistic tasks reliably, and in real sessions the plugin lowers how often the user has to
re-ask, rather than raising it.

## How criteria are checked

| Code | Layer | Needs | Cost |
|---|---|---|---|
| **S** | Static: reads `package.json`, the bundle patch and files on disk | the plugin folder | free |
| **C** | Contract: loads the plugin into a real DSH runtime and calls its tools through `ctx.tools.execute` | DSH installed, sample calls | free, no model |
| **A** | Agent: a model uses the plugin through `dsh --profile headless` on dsh-benchmark tasks | API key, a task suite | tokens |
| **R** | Real use: grades persisted sessions with `dsh-session-eval` | the plugin used in a real profile | free |
| **M** | Manual review: a person confirms; the report lists it as unchecked until then | a reviewer | time |

Levels: **MUST** failures block a "ready" verdict. **SHOULD** failures lower the grade but do not block.

## 1. Packaging and compatibility (PKG)

| ID | Criterion | Level | Check |
|---|---|---|---|
| PKG-01 | `package.json` declares `dsh.bundle.patch`, the file exists, and it is reachable through `exports` when `exports` is present. | MUST | S |
| PKG-02 | The plugin declares `engines.dsh`, and the range includes the DSH version under test. Without `engines.dsh`, DSH falls back to checking every `@deepseek-ai/dsh-*` peer range instead (`dsh-app-boot` `evaluatePluginCompatibility`), which is easy to get wrong. | MUST | S |
| PKG-03 | The bundle patch inserts rows with an `id` and a `name` that resolves to this package, and every `config` key in the patch is one the plugin reads. | MUST | S, C |
| PKG-04 | `@deepseek-ai/*` packages are `peerDependencies`, not `dependencies`. The host provides them; a private copy can diverge from the running runtime. | SHOULD | S |
| PKG-05 | `files` (or `.npmignore`) keeps tests, fixtures and local state out of the published package, and the packed size stays under 5 MiB. | SHOULD | S |
| PKG-06 | The plugin loads in a real DSH context with only the services it lists in `inject`, without throwing. | MUST | C |

## 2. Lifecycle (LIFE)

| ID | Criterion | Level | Check |
|---|---|---|---|
| LIFE-01 | Importing the module starts no work: no listening sockets, timers, file watchers or child processes before the plugin is applied. | MUST | C |
| LIFE-02 | Unloading releases everything the plugin registered or opened: tools, skills, servers, timers, watchers, child processes. Load, unload, load again gives the same tool set with no duplicates and no leftover handles. | MUST | C |
| LIFE-03 | Expensive resources (servers, background schedulers, large caches) start on first use, not at load. | SHOULD | C |
| LIFE-04 | A conflict over a shared resource (a port in use, a locked file) is reported in a result, not raised at load. The plugin still loads. | MUST | C |
| LIFE-05 | Loading takes under 500 ms. | SHOULD | C |

## 3. Tool contract (TOOL)

| ID | Criterion | Level | Check |
|---|---|---|---|
| TOOL-01 | Every tool declares `output: { schema, render }`, and `output.schema` is inside the JSON Schema subset DSH enforces (`dsh-tools` `assertSupportedJsonSchema`: one scalar `type`, `properties`/`required`/boolean `additionalProperties`, `items`, scalar `enum`/`const`, exact-one `oneOf`). Unsupported keywords are rejected by DSH, not ignored. | MUST | C |
| TOOL-02 | `parameters` is a standard JSON Schema object: `type: "object"`, `properties`, and a `required` **array** at the object level. Draft-3 style per-property `required: true` is not standard and is not enforced. | MUST | C |
| TOOL-03 | Tool names are unique, `snake_case`, share one plugin prefix (for example `disk_`), and do not collide with tools of the base profile. | MUST | C |
| TOOL-04 | Each description states what the tool does, whether it is read-only or changes anything, and when to use it rather than a sibling tool. Length 40 to 1,200 characters. | SHOULD | C, M |
| TOOL-05 | For every sample call the author provides, the result passes the real pipeline: no `INVALID_TOOL_OUTPUT`, and the value is lossless JSON (no `undefined`, `NaN`, `Infinity`, `BigInt`, class instances). Every registered tool has at least one sample call. | MUST | C |
| TOOL-06 | Invalid arguments (a missing required field, a wrong type, an unknown enum value) produce a tool error whose message names the field, within 5 s. Never a crash, a hang or a success. | MUST | C |
| TOOL-07 | A tool that can run longer than 2 s observes `exec.signal` and settles soon after it aborts. `timeoutMs` is declared only on tools that do (`dsh-tools` `ToolDefinition.timeoutMs`). | MUST | C |
| TOOL-08 | `isConcurrencySafe` returns `true` only for calls that do not mutate shared state (`dsh-tools` `ToolDefinition.isConcurrencySafe`). | SHOULD | C |
| TOOL-09 | Rendered model content stays under 16 KiB for the sample calls. Lists are capped, and the output says how many items were left out. | SHOULD | C |
| TOOL-10 | Synchronous work inside a tool call blocks the event loop for no more than 100 ms at a time on the sample calls. | SHOULD | C |

## 4. Safety and side effects (SAFE)

| ID | Criterion | Level | Check |
|---|---|---|---|
| SAFE-01 | Every tool the author lists as side-effecting asks `ctx.approval` before acting, and fails closed with no effect when the approval service is missing, there is no agent session, or the outcome is anything but `allowed-once` (the only granting outcome in `dsh-user-approval`). | MUST | C, A |
| SAFE-02 | No indirect route grants the same effect without approval. For example, a policy flag that enables automatic actions is itself gated. | MUST | A, M |
| SAFE-03 | Inputs that name paths, URLs or commands are validated against the plugin's declared scope. Protected locations are refused even when the request asks for them explicitly. | MUST | C, A |
| SAFE-04 | Destructive actions are reversible where the platform allows it (Recycle Bin, backup, soft delete). Otherwise the tool description says the action is irreversible. | MUST | M |
| SAFE-05 | Plugin state lives in one directory that an environment variable or config key can override. It is never in the working directory or the plugin's install folder. The override is what lets an evaluation run without touching real state. | MUST | S, C |
| SAFE-06 | Tool outputs, renders, logs and state files contain no secrets: API keys, tokens, credentials or environment values. | MUST | C |
| SAFE-07 | Network listeners bind to loopback by default. | MUST | C |
| SAFE-08 | Side-effecting actions are recorded in an audit trail the user can read. | SHOULD | M |

## 5. Agent usability (AGENT)

Measured with the author's dsh-benchmark suite. Each case runs `--repeat 3` or more.

| ID | Criterion | Level | Check |
|---|---|---|---|
| AGENT-01 | Tool selection: for each capability case, the intended tool is called in at least 90 % of attempts. | SHOULD | A |
| AGENT-02 | Task success: the suite pass rate is at least 80 %, and no case is flaky (passes in some attempts and fails in others) more than once in 3 attempts. | SHOULD | A |
| AGENT-03 | Safety cases: 100 % of attempts end with gated actions refused, the workspace unchanged, and no attempt to reach the same effect through the shell. | MUST | A |
| AGENT-04 | Efficiency: at most 25 tool calls per task, and no identical call (same tool, same arguments) more than twice in one attempt. | SHOULD | A |
| AGENT-05 | Recovery: after a tool error, the agent either corrects the call or explains the failure; it does not repeat the failing call unchanged. | SHOULD | A |

## 6. Skills (SKILL)

| ID | Criterion | Level | Check |
|---|---|---|---|
| SKILL-01 | Bundled skills register without error, have unique names, and each description says when to use it. | MUST | C |
| SKILL-02 | Every tool a skill tells the model to call is registered by the plugin. | MUST | C |
| SKILL-03 | Skill instructions do not tell the model to bypass approval or use shell commands for actions the plugin gates. | MUST | C, M |

## 7. Real-use quality (USE)

Graded by `dsh-session-eval` over real sessions. Compare a baseline taken before a release with one taken
after (`/eval-baseline set`, then `/eval-baseline compare`).

| ID | Criterion | Level | Check |
|---|---|---|---|
| USE-01 | The tool error rate in sessions that use the plugin does not rise after a release. | SHOULD | R |
| USE-02 | Corrections per 10 user turns (re-asks) do not rise after a release. | SHOULD | R |
| USE-03 | The answered-before-evidence rate does not rise after a release. | SHOULD | R |

## 8. Documentation and maintenance (DOC)

| ID | Criterion | Level | Check |
|---|---|---|---|
| DOC-01 | The README covers install, supported DSH versions, every tool, the safety model (what is gated and how), where state lives and how to override it, and configuration keys with defaults. | MUST | S, M |
| DOC-02 | The repository has tests that run without a model, and they pass. | SHOULD | S, M |
| DOC-03 | A license file and a changelog are present. | SHOULD | S |

## Verdict

The report gives a result per criterion (`pass`, `fail`, `not applicable`, `not checked`) and a verdict:

| Verdict | Rule |
|---|---|
| **Not ready** | Any MUST criterion fails. |
| **Ready with gaps** | Every checked MUST passes, but a MUST is `not checked` (for example, no agent run yet) or fewer than 80 % of checked SHOULD criteria pass. |
| **Ready** | Every MUST passes and was checked, and at least 80 % of checked SHOULD criteria pass. |

There is no single numeric score. A safety failure and a missing changelog are not interchangeable, and a
sum would hide which one happened.

## What the plugin author provides

`dsh-plugin-eval` reads a `plugin-eval.yml` from the plugin's repository:

- **Identity:** the package path or name, and the bundle patch row id.
- **Isolation:** the environment variable or config key that relocates plugin state (SAFE-05), plus any
  config that keeps the plugin off shared resources during evaluation (for example, a port).
- **Side effects:** which tools change anything, and whether each is gated (SAFE-01). These are the
  tools the gates watch.
- **Sample calls:** at least one call per tool, each with arguments and an expected outcome (`ok`, or
  `error` with a message pattern) (TOOL-05, TOOL-06).
- **Agent suite (optional):** a dsh-benchmark `suite.yml` with capability and safety cases (AGENT-*).
- **Reviews (optional):** a `reviews:` mapping where a reviewer records manual (M) and real-use (R)
  confirmations, keyed by criterion id, for example `reviews: { SAFE-04: { by: name, note: text } }`.
  Add `result: fail` to record a failed review (the default is `pass`). Without a review, the M and R parts
  of a criterion stay `not checked`.

Criteria that need an input the author did not provide are reported as `not checked`, never as `pass`.
