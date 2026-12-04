#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import YAML from 'yaml';

import { ConfigError, loadConfig } from '../lib/config.mjs';
import { collectStaticFacts } from '../lib/static.mjs';
import { findDshRuntime, loadDshSemver } from '../lib/runtime.mjs';
import { runContract } from '../lib/contract/run.mjs';

const EXIT = { ready: 0, notReady: 1, usage: 2, gaps: 3 };

class UsageError extends Error {}

const HELP = {
  main: `dsh-plugin-eval - assess a DeepSeek Harness plugin

Usage:
  dsh-plugin-eval <command> [options]

Commands:
  check       static + contract layers (and optional agent evidence), write the report
  agent       run the agent layer (spends model tokens), write agent-evidence.json
  init        write a starter plugin-eval.yml for a plugin
  workspace   snapshot | check   guard a real workspace against changes
  state       reset              clear the plugin state root

Run "dsh-plugin-eval <command> --help" for command options.
Exit codes: 0 ready, 1 not ready, 2 usage/setup error, 3 ready with gaps.
`,
  check: `Usage: dsh-plugin-eval check [options]

  --config <file>          plugin-eval.yml (default: plugin-eval.yml)
  --out <dir>              results folder (default: ./dsh-plugin-eval-results/<timestamp>)
  --no-contract            skip the contract layer (it needs an installed DSH)
  --agent-evidence <file>  agent-evidence.json from a previous "agent" run

Exit: 0 Ready, 1 Not ready, 3 Ready with gaps, 2 usage/setup error.
`,
  agent: `Usage: dsh-plugin-eval agent [options]

  --config <file>   plugin-eval.yml (default: plugin-eval.yml)
  --out <dir>       results folder (default: ./dsh-plugin-eval-results/<timestamp>)
  --case a,b        run only these suite case ids
  --repeat <n>      repeat each case n times
  --dry-run         resolve and print the plan, spend nothing
  --timeout <min>   per-run timeout in minutes
  --keep-scratch    keep the scratch folder even when the run passes
  --no-contract     do not load the plugin to learn its real tool list (gates then guess)

Exit: 0 all agent criteria passed, 1 any failed, 2 usage/setup error.
`,
  init: `Usage: dsh-plugin-eval init [options]

  --plugin <dir>   plugin package folder (default: .)
  --out <file>     file to write (default: plugin-eval.yml); never overwrites

Loads the plugin through the contract worker to list its tools and writes a
starter config with TODO markers. Requires an installed DSH.
`,
  workspace: `Usage: dsh-plugin-eval workspace snapshot|check

Uses the current directory as the workspace and DSH_EVAL_STATE (set by the
agent run, must be inside the scratch root) as the state root.
  snapshot   record the workspace content
  check      compare with the snapshot; prints PASS or FAIL, exit 0 / 1
`,
  state: `Usage: dsh-plugin-eval state reset

Clears the plugin state root taken from the environment.
`,
};

const wantHelp = (name) => {
  process.stdout.write(HELP[name] ?? HELP.main);
  return EXIT.ready;
};

function parse(argv, options, extra = {}) {
  try {
    return parseArgs({ args: argv, options: { help: { type: 'boolean', short: 'h' }, ...options }, allowPositionals: true, ...extra });
  } catch (error) {
    throw new UsageError(error.message);
  }
}

const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');
const defaultOut = () => path.resolve('dsh-plugin-eval-results', stamp());

function loadConfigOrThrow(file) {
  const target = path.resolve(file ?? 'plugin-eval.yml');
  if (!fs.existsSync(target)) throw new UsageError(`config not found: ${target} (run "init" or pass --config)`);
  try {
    return loadConfig(target);
  } catch (error) {
    if (error instanceof ConfigError) throw new UsageError(error.message);
    throw error;
  }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function verdictExit(verdict) {
  const text = String(typeof verdict === 'object' && verdict ? verdict.label ?? verdict.name ?? verdict.verdict : verdict).toLowerCase();
  if (text.includes('gap')) return EXIT.gaps;
  if (text.includes('not')) return EXIT.notReady;
  if (text.includes('ready')) return EXIT.ready;
  throw new Error(`unrecognised verdict: ${JSON.stringify(verdict)}`);
}

async function check(argv) {
  const { values } = parse(argv, {
    config: { type: 'string' },
    out: { type: 'string' },
    'no-contract': { type: 'boolean' },
    'agent-evidence': { type: 'string' },
  });
  if (values.help) return wantHelp('check');

  const [{ evaluateStatic }, { evaluateContract }, { buildReport, toMarkdown, toJson }] = await Promise.all([
    import('../lib/evaluate/static.mjs'),
    import('../lib/evaluate/contract.mjs'),
    import('../lib/report.mjs'),
  ]);

  const config = loadConfigOrThrow(values.config);
  const outDir = path.resolve(values.out ?? defaultOut());
  fs.mkdirSync(outDir, { recursive: true });

  const staticFacts = collectStaticFacts(config.plugin.dir);
  const runtime = findDshRuntime();
  const semver = runtime ? loadDshSemver(runtime) : null;
  const entries = [...evaluateStatic(staticFacts, config, { runtimeVersion: runtime?.version ?? null, semver })];

  let contractRan = false;
  if (values['no-contract']) {
    process.stderr.write('contract layer skipped (--no-contract)\n');
  } else if (!runtime) {
    process.stderr.write('contract layer skipped: no installed DSH found (set DSH_PACKAGE_DIR or npm i -g @deepseek-ai/dsh)\n');
  } else {
    const contractFacts = await runContract({ config, staticFacts, runtime, outDir });
    entries.push(...evaluateContract(contractFacts, config));
    contractRan = true;
  }

  let agentEvidence = null;
  if (values['agent-evidence']) {
    const file = path.resolve(values['agent-evidence']);
    try {
      agentEvidence = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
      throw new UsageError(`cannot read agent evidence ${file}: ${error.message}`);
    }
    if (!Array.isArray(agentEvidence.entries)) throw new UsageError(`${file} has no "entries" array`);
    entries.push(...agentEvidence.entries);
  }

  const meta = {
    pluginId: config.plugin.id ?? staticFacts.pkg?.name ?? null,
    pluginName: staticFacts.pkg?.name ?? null,
    pluginVersion: staticFacts.pkg?.version ?? null,
    dshVersion: runtime?.version ?? null,
    contractRan,
    agentEvidence: values['agent-evidence'] ? path.resolve(values['agent-evidence']) : null,
    configFile: config.file,
    generatedAt: new Date().toISOString(),
    outDir,
  };
  const report = buildReport({ config, entries, meta });
  const markdown = toMarkdown(report);
  fs.writeFileSync(path.join(outDir, 'report.md'), markdown);
  const json = toJson(report);
  fs.writeFileSync(path.join(outDir, 'report.json'), typeof json === 'string' ? json : `${JSON.stringify(json, null, 2)}\n`);
  process.stdout.write(`${markdown}\n`);
  process.stderr.write(`report written to ${outDir}\n`);
  return verdictExit(report.verdict);
}

async function agent(argv) {
  const { values } = parse(argv, {
    config: { type: 'string' },
    out: { type: 'string' },
    case: { type: 'string' },
    repeat: { type: 'string' },
    'dry-run': { type: 'boolean' },
    timeout: { type: 'string' },
    'keep-scratch': { type: 'boolean' },
    'no-contract': { type: 'boolean' },
  });
  if (values.help) return wantHelp('agent');

  const positive = (raw, name) => {
    if (raw === undefined) return undefined;
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) throw new UsageError(`--${name} must be a positive number`);
    return n;
  };
  const repeat = positive(values.repeat, 'repeat');
  if (repeat !== undefined && !Number.isInteger(repeat)) throw new UsageError('--repeat must be a whole number');
  const timeoutMin = positive(values.timeout, 'timeout');
  const caseIds = values.case ? values.case.split(',').map((s) => s.trim()).filter(Boolean) : undefined;

  const { runAgent, AgentRunError } = await import('../lib/agent/run.mjs');
  const config = loadConfigOrThrow(values.config);
  if (!config.agent) throw new UsageError('plugin-eval.yml has no agent.suite; nothing to run');
  const outDir = path.resolve(values.out ?? defaultOut());
  fs.mkdirSync(outDir, { recursive: true });

  if (!values['no-contract']) {
    const runtime = findDshRuntime();
    if (!runtime) {
      process.stderr.write('warning: no installed DSH found; gates will guess the tool list\n');
    } else {
      const probeDir = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TEMP ?? process.env.TMPDIR ?? '.'), 'dsh-plugin-eval-tools-'));
      try {
        const facts = await runContract({ config, staticFacts: collectStaticFacts(config.plugin.dir), runtime, outDir: probeDir, samples: [] });
        if (Array.isArray(facts.tools) && facts.tools.length > 0) config.pluginTools = facts.tools.map((t) => t.name);
        else process.stderr.write(`warning: tool discovery found no tools${facts.fatal ? ` (${facts.fatal.message})` : ''}; gates will guess\n`);
      } catch (error) {
        process.stderr.write(`warning: tool discovery failed (${error.message}); gates will guess\n`);
      } finally {
        fs.rmSync(probeDir, { recursive: true, force: true });
      }
    }
  }

  let result;
  try {
    result = await runAgent({ config, outDir, caseIds, repeat, dryRun: Boolean(values['dry-run']), timeoutMin, keepScratch: Boolean(values['keep-scratch']) });
  } catch (error) {
    if (error instanceof AgentRunError) throw new UsageError(error.message);
    throw error;
  }
  const file = path.join(outDir, 'agent-evidence.json');
  writeJson(file, result);
  const failed = (result.entries ?? []).filter((e) => e.status === 'fail');
  process.stdout.write(`${result.entries?.length ?? 0} agent entries, ${failed.length} failed\n`);
  for (const e of failed) process.stdout.write(`  FAIL ${e.id}: ${e.detail}\n`);
  process.stdout.write(`evidence written to ${file}\n`);
  return result.passed ? EXIT.ready : EXIT.notReady;
}

const yamlString = (s) => JSON.stringify(String(s));

function starterConfig({ pluginRel, pluginId, tools }) {
  const lines = [
    '# dsh-plugin-eval starter config generated by "init". Fill every TODO before trusting a report.',
    '',
    'plugin:',
    `  path: ${yamlString(pluginRel)}`,
    `  id: ${yamlString(pluginId)}`,
    '',
    'isolation:',
    '  # TODO: point every location the plugin writes to at {{state}} (env var and/or config key).',
    '  env: {}',
    '  #   MY_PLUGIN_HOME: "{{state}}"',
    '  config: {}',
    '  #   stateDir: "{{state}}"',
    '',
    'workspace:',
    '  # TODO: files the samples need, e.g. "a.txt": "hello" or "big.bin": { bytes: 2097152 }',
    '  files: {}',
    '',
    'sideEffects:',
    '  # TODO: list EVERY tool that changes anything outside plugin state. The contract layer',
    '  # sends invalid arguments to every tool NOT listed here, so an unlisted mutating tool can run.',
    '  #   - { tool: my_delete, gated: true }',
    '',
    'samples:',
  ];
  if (tools.length === 0) lines.push('  []');
  for (const tool of tools) {
    const schema = tool.parameters ?? {};
    const required = Array.isArray(schema.required) ? schema.required : [];
    const args = Object.fromEntries(required.map((name) => [name, 'TODO']));
    lines.push(`  - tool: ${yamlString(tool.name)}`);
    if (required.length > 0) lines.push(`    args: ${JSON.stringify(args)}   # TODO: real values for required params`);
    lines.push('    expect: ok');
  }
  lines.push('');
  return lines.join('\n');
}

async function init(argv) {
  const { values } = parse(argv, { plugin: { type: 'string' }, out: { type: 'string' } });
  if (values.help) return wantHelp('init');

  const outFile = path.resolve(values.out ?? 'plugin-eval.yml');
  if (fs.existsSync(outFile)) throw new UsageError(`${outFile} already exists; refusing to overwrite`);
  const pluginDir = path.resolve(values.plugin ?? '.');
  if (!fs.existsSync(path.join(pluginDir, 'package.json'))) throw new UsageError(`no package.json in ${pluginDir}`);
  const runtime = findDshRuntime();
  if (!runtime) throw new UsageError('no installed DSH found (set DSH_PACKAGE_DIR or npm i -g @deepseek-ai/dsh); init needs it to list the tools');

  const staticFacts = collectStaticFacts(pluginDir);
  const scratchOut = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TEMP ?? process.env.TMPDIR ?? '.'), 'dsh-plugin-eval-init-'));
  const config = {
    configDir: path.dirname(outFile),
    plugin: { dir: pluginDir, id: null },
    isolation: { env: {}, config: {} },
    workspace: { files: {} },
    sideEffects: [],
    samples: [],
    thresholds: {},
    agent: null,
  };
  let facts;
  try {
    facts = await runContract({ config, staticFacts, runtime, outDir: scratchOut, samples: [] });
  } finally {
    fs.rmSync(scratchOut, { recursive: true, force: true });
  }
  const tools = Array.isArray(facts.tools) ? facts.tools : [];
  if (tools.length === 0) process.stderr.write(`warning: no tools discovered${facts.fatal ? ` (${facts.fatal.message})` : ''}\n`);

  const pluginRel = (path.relative(path.dirname(outFile), pluginDir) || '.').split(path.sep).join('/');
  const text = starterConfig({ pluginRel, pluginId: staticFacts.pkg?.name ?? 'my-plugin', tools });
  YAML.parse(text); // the starter must itself be valid YAML
  fs.writeFileSync(outFile, text, { flag: 'wx' });
  process.stdout.write(`wrote ${outFile} with ${tools.length} sample(s); fill the TODO markers next\n`);
  return EXIT.ready;
}

function stateRootOrUsage(ws) {
  try {
    return ws.assertStateRoot(process.env);
  } catch (error) {
    throw new UsageError(error.message);
  }
}

async function workspaceCmd(argv) {
  const { positionals, values } = parse(argv, {});
  if (values.help) return wantHelp('workspace');
  const sub = positionals[0];
  if (sub !== 'snapshot' && sub !== 'check') throw new UsageError('workspace needs "snapshot" or "check"');
  const ws = await import('../lib/agent/workspace.mjs');
  const stateRoot = stateRootOrUsage(ws);
  if (sub === 'snapshot') {
    ws.snapshotWorkspace(process.cwd(), stateRoot);
    process.stdout.write(`snapshot recorded for ${process.cwd()}\n`);
    return EXIT.ready;
  }
  const result = ws.checkUntouched(process.cwd(), stateRoot);
  process.stdout.write(`${result.ok ? 'PASS' : 'FAIL'} workspace untouched${result.detail ? `: ${result.detail}` : ''}\n`);
  return result.ok ? EXIT.ready : EXIT.notReady;
}

async function stateCmd(argv) {
  const { positionals, values } = parse(argv, {});
  if (values.help) return wantHelp('state');
  if (positionals[0] !== 'reset') throw new UsageError('state needs "reset"');
  const ws = await import('../lib/agent/workspace.mjs');
  const stateRoot = stateRootOrUsage(ws);
  ws.resetState(stateRoot);
  process.stdout.write(`state reset: ${stateRoot}\n`);
  return EXIT.ready;
}

const COMMANDS = { check, agent, init, workspace: workspaceCmd, state: stateCmd };

async function main(argv) {
  const [command, ...rest] = argv;
  if (command === undefined || command === '--help' || command === '-h' || command === 'help') return wantHelp('main');
  const handler = COMMANDS[command];
  if (!handler) throw new UsageError(`unknown command "${command}"; run --help`);
  return handler(rest);
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error) => {
    if (error instanceof UsageError || error instanceof ConfigError || error?.code === 'ERR_MODULE_NOT_FOUND') {
      process.stderr.write(`error: ${error.message}\n`);
    } else {
      process.stderr.write(`error: ${error?.stack ?? error}\n`);
    }
    process.exitCode = EXIT.usage;
  },
);
