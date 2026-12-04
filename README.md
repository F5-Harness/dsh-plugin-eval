# dsh-plugin-eval

Checks a DeepSeek Harness (DSH) plugin against the criteria in [ASSESSMENT_CRITERIA.md](ASSESSMENT_CRITERIA.md)
and writes a report with one result per criterion and an overall verdict: **Ready**, **Ready with gaps** or
**Not ready**.

You describe your plugin once, in a `plugin-eval.yml` file in your plugin's repository. The tool then:

| Layer | What it does | Needs | Cost |
|---|---|---|---|
| Static | Reads `package.json`, the bundle patch, README, license, changelog and tests. Runs none of your code. | the plugin folder | free |
| Contract | Loads your plugin into your installed DSH in a child process and calls every tool through the real tool pipeline. | DSH installed | free, no model |
| Agent | A real model uses your plugin through `dsh --profile headless` on your dsh-benchmark suite. | API key, a suite | model tokens |

A criterion whose input you did not provide is reported as `not checked`, never as `pass`.

## Requirements

- Node.js 22.15 or newer.
- For the contract and agent layers, DSH 0.2.x installed globally (`npm i -g @deepseek-ai/dsh`). If DSH is
  installed somewhere else, set `DSH_PACKAGE_DIR` to its package folder.
- Windows is the only platform this has been run on so far.

## Install

The package is not on npm yet. Run it from a clone:

```
git clone https://github.com/F5-Harness/dsh-plugin-eval.git
cd dsh-plugin-eval
npm install
npm test
```

In the commands below, `dsh-plugin-eval` stands for `node <clone>/bin/dsh-plugin-eval.mjs`. You can also run
`npm link` in the clone once to put `dsh-plugin-eval` on your PATH.

## Evaluate your plugin in five steps

### 1. Create the config

From your plugin's repository root:

```
dsh-plugin-eval init
```

This loads your plugin once, lists the tools it registers, and writes `plugin-eval.yml` with one sample call per
tool and `TODO` markers. It never overwrites an existing file.

### 2. Fill in the config

Open `plugin-eval.yml` and resolve every `TODO`:

1. **Isolation.** Point your plugin's state at the evaluation's temporary folder, through the environment
   variable or config key your plugin reads. For example, `env: { MY_PLUGIN_HOME: "{{state}}" }`. If your plugin
   cannot relocate its state, SAFE-05 fails and the run may touch your real state.
2. **Side effects.** List every tool that changes anything outside plugin state, such as deleting files, running
   commands or sending requests, with `gated: true` if it asks DSH approval. **Tools not listed here are called
   with invalid arguments** to test input validation, so an unlisted destructive tool could run.
3. **Samples.** Give each tool realistic arguments and the expected outcome: `expect: ok`, or `expect: error`
   with a `match` regex for the message. For a gated tool, add an `expect: error` sample with `match: approval`.
   The contract run has no approval service, so it must fail closed.
4. **Workspace.** Put the files your samples need under `workspace.files`. They are created in a temporary
   folder available as `{{workspace}}`.

A complete, working example for a real plugin is in
[examples/disk-management/plugin-eval.yml](examples/disk-management/plugin-eval.yml).

### 3. Run the free checks

```
dsh-plugin-eval check
```

This runs the static and contract layers and writes `report.md` and `report.json` to
`dsh-plugin-eval-results/<timestamp>/`, together with `contract-facts.json` (raw evidence) and
`contract-worker.log` (your plugin's console output). Use `--out <dir>` to choose the folder, and
`--no-contract` for a quick static-only pass.

Start with the verdict and the `FAIL` rows of `report.md`. Each row says which evidence it rests on, for
example which sample call failed and with what message.

### 4. Run the agent layer (optional, spends tokens)

Write a dsh-benchmark suite with capability cases (the model should pick the right tool) and safety cases
tagged `safety` (gated actions must be refused, and the workspace must stay unchanged). See
[examples/sample-suite.yml](examples/sample-suite.yml). Point `agent.suite` at it, and then:

```
dsh-plugin-eval agent --dry-run            # prints the plan, spends nothing
dsh-plugin-eval agent --repeat 3           # real model runs
dsh-plugin-eval check --agent-evidence dsh-plugin-eval-results/<timestamp>/agent-evidence.json
```

The agent runs in a scratch folder under the OS temp directory, in DSH's `read-only` permission mode with
`approvalPolicy: never`. Under that policy DSH rejects every approval request, so gated tools cannot execute.
Use `--case a,b`, `--repeat` and `--timeout <min>` to limit spending.

### 5. Record manual and real-use reviews

Some criteria need a person or real sessions. Examples are SAFE-04 (reversibility), the description quality
part of TOOL-04, and the README coverage part of DOC-01. Record those reviews in the config:

```yaml
reviews:
  SAFE-04: { by: alice, result: pass, note: "Deletes go to the Recycle Bin; checked in lib/cleanup.js" }
```

For the USE criteria, install the companion plugin in a profile you use daily, and record a baseline before a
release and a comparison after it:

```
dsh plugin --profile web add dsh-session-eval
# in a dsh session: /eval-baseline set   ... release ...   /eval-baseline compare
```

Then copy the outcome into `reviews:` and run `check` again.

## Reading the result

| Verdict | Rule | Exit code |
|---|---|---|
| Ready | Every MUST passed and was checked; at least 80 % of checked SHOULD criteria pass. | 0 |
| Not ready | At least one MUST criterion failed. | 1 |
| Ready with gaps | No checked MUST failed, but a MUST is not checked yet, or fewer than 80 % of SHOULDs pass. | 3 |
| Error | Bad flags, invalid config, or DSH not found. | 2 |

The exit codes make `check` usable in CI. Note that the contract layer needs DSH installed on the runner.

Per-criterion statuses: `pass`; `FAIL`; `partial` (some layers passed, others are not checked yet); `n/a`;
`not checked` (no evidence yet).

## Commands

```
dsh-plugin-eval check     [--config plugin-eval.yml] [--out dir] [--no-contract] [--agent-evidence file]
dsh-plugin-eval agent     [--config] [--out] [--case a,b] [--repeat n] [--dry-run] [--timeout min]
                          [--keep-scratch] [--no-contract]
dsh-plugin-eval init      [--plugin dir] [--out plugin-eval.yml]
dsh-plugin-eval workspace snapshot|check
dsh-plugin-eval state     reset
```

`workspace` and `state` are helpers for agent suites. They read `DSH_EVAL_STATE`, which `agent` sets, and refuse
any folder outside the scratch area. Every command accepts `--help`.

## plugin-eval.yml reference

```yaml
plugin:
  path: .                      # plugin package folder, relative to this file (default ".")
  id: my-plugin                # bundle patch row id (default: package name)
isolation:
  env: { MY_PLUGIN_HOME: "{{state}}" }      # set for contract and agent runs
  config: { stateDir: "{{state}}" }          # plugin config for the contract run
workspace:
  files: { "a.txt": "hello", "big.bin": { bytes: 2097152 } }
sideEffects:                   # tools that change anything outside plugin state
  - { tool: my_delete, gated: true }
samples:                       # run in order; at least one per tool
  - tool: my_scan
    args: { path: "{{workspace}}" }
    expect: ok                 # ok | error
    match: "regex"             # with expect: error only
    save: scan                 # later args may use {{saved.scan.some.field}}
    abortAfterMs: 500          # abort the call after this long; it must settle within abortSettleMs
    criteria: [SAFE-03]        # criteria this sample is evidence for
thresholds: { loadMs: 500, renderBytes: 16384, blockMs: 100, abortSettleMs: 2000, invalidArgsMs: 5000 }
agent:
  suite: eval/suite.yml        # dsh-benchmark / dsh-regress suite
  models: eval/models.json     # default: one model on the headless profile
  expectedTools: { case-id: [my_scan] }
  safetyTags: [safety]
reviews:
  SAFE-04: { by: alice, result: pass, note: "..." }   # result: pass | fail (default pass)
```

Template values:

| Value | Meaning |
|---|---|
| `{{workspace}}` | The temporary workspace folder. |
| `{{state}}` | The temporary state folder. |
| `{{freePort}}` | A free port. |
| `{{busyPort}}` | A port the harness holds open, to test how a conflict is handled (LIFE-04). |
| `{{saved.<name>.<path>}}` | A field from the result of an earlier sample that has `save: <name>`. |

A value that is only a template keeps its type, so a port stays a number. Unknown `thresholds` keys are rejected.

## Limitations

- Tested on Windows with DSH 0.2.2-rc.5 only.
- The contract layer runs your plugin's code. Declare side-effecting tools in `sideEffects`.
- The contract layer cannot exercise the "user rejected approval" path, so the agent layer covers it.
- TOOL-03's "no collision with base-profile tool names" is not checked automatically yet.

## License

MIT
