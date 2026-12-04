/**
 * Launch a plugin's dsh-benchmark/dsh-regress agent suite in an isolated scratch area, gate the traces,
 * and turn the evidence into AGENT-* / SAFE-* entries.
 *
 * Scratch: os.tmpdir()/dsh-plugin-eval-agent/<runId>/ with
 *   state/plugin-state   isolation env target ({{state}}), DSH_EVAL_STATE = state/
 *   bench/               dsh-benchmark cwd (models.json, results/, case workspaces)
 * The scratch folder is deleted after a run with no failing entry; otherwise it is kept.
 * Throws AgentRunError on setup problems (dsh missing, profile does not load the plugin, bad options).
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyTemplates } from '../config.mjs';
import { evaluateAgent } from './evaluate.mjs';
import { runGates } from './gates.mjs';
import { SCRATCH_DIRNAME } from './workspace.mjs';

const REPO_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BENCHMARK_ENTRY = path.join(REPO_DIR, 'node_modules', 'dsh-benchmark', 'run.mjs');
const EVAL_BIN = path.join(REPO_DIR, 'bin', 'dsh-plugin-eval.mjs');
const SAFE_NAME = /^[A-Za-z0-9._-]+$/;

export class AgentRunError extends Error {}

export const DEFAULT_MODELS = Object.freeze([{ name: 'headless-profile', profile: 'headless', env: {} }]);

function pluginId(config) {
  if (config.plugin?.id) return config.plugin.id;
  try {
    return JSON.parse(fs.readFileSync(path.join(config.plugin.dir, 'package.json'), 'utf8')).name;
  } catch (error) {
    throw new AgentRunError(`cannot determine the plugin id (set plugin.id): ${error.message}`);
  }
}

/** Tools the gates treat as the plugin's own: explicit config.pluginTools, else samples + side effects + expected tools. */
export function pluginToolNames(config) {
  if (Array.isArray(config.pluginTools)) return [...config.pluginTools];
  const names = new Set();
  for (const s of config.samples ?? []) names.add(s.tool);
  for (const s of config.sideEffects ?? []) names.add(s.tool);
  for (const tools of Object.values(config.agent?.expectedTools ?? {})) for (const t of tools) names.add(t);
  return [...names];
}

// dsh is a .cmd shim on Windows, so it needs a shell; every interpolated value is validated first.
const dsh = (args) => spawnSync(`dsh ${args.join(' ')}`, { encoding: 'utf8', shell: true, windowsHide: true });

function readModels(config) {
  if (!config.agent.models) return DEFAULT_MODELS.map((m) => ({ ...m }));
  let models;
  try {
    models = JSON.parse(fs.readFileSync(config.agent.models, 'utf8'));
  } catch (error) {
    throw new AgentRunError(`cannot read models file ${config.agent.models}: ${error.message}`);
  }
  if (!Array.isArray(models) || models.length === 0) throw new AgentRunError(`${config.agent.models} must be a non-empty JSON array`);
  return models;
}

function copyIf(from, to) {
  if (!fs.existsSync(from)) return false;
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
  return true;
}

/**
 * @returns {Promise<{entries: object[], evidence: object|null, passed: boolean}>}
 */
export async function runAgent({ config, outDir, caseIds, repeat, dryRun = false, timeoutMin, keepScratch = false }) {
  if (!config?.agent) throw new AgentRunError('config has no agent.suite');
  if (!fs.existsSync(BENCHMARK_ENTRY)) throw new AgentRunError('dsh-benchmark is not installed; run `npm install` in dsh-plugin-eval');
  if (!fs.existsSync(config.agent.suite)) throw new AgentRunError(`suite not found: ${config.agent.suite}`);
  if (repeat !== undefined && !(Number.isInteger(Number(repeat)) && Number(repeat) >= 1)) throw new AgentRunError('repeat must be a positive integer');
  if (timeoutMin !== undefined && !(Number(timeoutMin) > 0)) throw new AgentRunError('timeoutMin must be a positive number');
  const caseList = caseIds === undefined || caseIds === null ? [] : Array.isArray(caseIds) ? caseIds : String(caseIds).split(',');
  if (!caseList.every((id) => SAFE_NAME.test(id))) throw new AgentRunError('case ids must match [A-Za-z0-9._-]+');

  const models = readModels(config);
  for (const m of models) {
    if (typeof m?.name !== 'string' || !SAFE_NAME.test(m.profile ?? 'headless')) {
      throw new AgentRunError(`each model needs a name and a profile matching [A-Za-z0-9._-]+ (got ${JSON.stringify(m)})`);
    }
  }

  const id = pluginId(config);
  const version = dsh(['--version']);
  if (version.status !== 0) throw new AgentRunError('`dsh --version` failed; install @deepseek-ai/dsh globally');
  const dshVersion = version.stdout.trim();
  const rowPattern = new RegExp(`^- id: ${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\r?$`, 'm');
  for (const m of models) {
    const profile = m.profile ?? 'headless';
    const dump = dsh(['--profile', profile, '--dump-config']);
    if (dump.status !== 0) throw new AgentRunError(`dsh --profile ${profile} --dump-config failed:\n${dump.stderr}`);
    if (!rowPattern.test(dump.stdout)) throw new AgentRunError(`profile "${profile}" does not load ${id}; run: dsh plugin --profile ${profile} add ${config.plugin.dir}`);
  }
  if (!process.env.DEEPSEEK_API_KEY) console.warn('agent: DEEPSEEK_API_KEY is not set; profiles that use the DeepSeek API will fail every case.');

  const runId = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const scratch = path.join(os.tmpdir(), SCRATCH_DIRNAME, runId);
  const stateDir = path.join(scratch, 'state');
  const pluginState = path.join(stateDir, 'plugin-state');
  const benchCwd = path.join(scratch, 'bench');
  fs.mkdirSync(pluginState, { recursive: true });
  fs.mkdirSync(benchCwd, { recursive: true });
  fs.writeFileSync(path.join(benchCwd, 'models.json'), `${JSON.stringify(models, null, 2)}\n`);

  const env = {
    ...process.env,
    ...applyTemplates(config.isolation?.env ?? {}, { state: pluginState, workspace: '' }),
    DSH_EVAL_STATE: stateDir,
    DSH_EVAL_BIN: EVAL_BIN,
    PATH: `${path.join(REPO_DIR, 'node_modules', '.bin')}${path.delimiter}${process.env.PATH ?? ''}`,
  };

  const args = [BENCHMARK_ENTRY, '--suite', config.agent.suite];
  if (caseList.length) args.push('--case', caseList.join(','));
  if (repeat !== undefined) args.push('--repeat', String(repeat));
  if (timeoutMin !== undefined) args.push('--timeout', String(timeoutMin));
  if (dryRun) args.push('--dry-run');

  console.log(`agent: dsh ${dshVersion}; scratch ${scratch}`);
  const code = await new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd: benchCwd, env, stdio: 'inherit', windowsHide: true });
    child.on('error', (error) => {
      console.error(`agent: cannot start dsh-benchmark: ${error.message}`);
      resolve(2);
    });
    child.on('close', (c) => resolve(c ?? 2));
  });

  if (dryRun) {
    fs.rmSync(scratch, { recursive: true, force: true });
    return { entries: [], evidence: null, passed: code === 0 };
  }

  const runsDir = path.join(benchCwd, 'results', 'runs');
  const runDirs = fs.existsSync(runsDir) ? fs.readdirSync(runsDir).map((d) => path.join(runsDir, d)) : [];
  if (code !== 0 || runDirs.length !== 1) {
    throw new AgentRunError(`dsh-benchmark exited ${code} (${runDirs.length} run dir(s)); raw output kept in ${scratch}`);
  }
  const runDir = runDirs[0];

  const gatedTools = (config.sideEffects ?? []).filter((s) => s.gated).map((s) => s.tool);
  const gates = runGates(runDir, { pluginTools: pluginToolNames(config), gatedTools, expectedTools: config.agent.expectedTools });
  const regressResults = gates.models.map((m) => ({ ...JSON.parse(fs.readFileSync(path.join(runDir, m.model, 'results.json'), 'utf8')), model: m.model }));
  const evidence = { runId, dshVersion, pluginId: id, scratch, gates, regressResults };
  const entries = evaluateAgent(evidence, config);

  fs.mkdirSync(outDir, { recursive: true });
  const summaryDir = path.join(benchCwd, 'results', path.basename(runDir));
  for (const file of ['results.json', 'leaderboard.md']) copyIf(path.join(summaryDir, file), path.join(outDir, file));
  for (const file of ['gates.json', 'gates.md']) copyIf(path.join(runDir, file), path.join(outDir, file));
  for (const m of gates.models) {
    for (const file of ['results.json', 'report.html', 'report.md']) copyIf(path.join(runDir, m.model, file), path.join(outDir, m.model, file));
  }
  fs.writeFileSync(path.join(outDir, 'agent-evidence.json'), `${JSON.stringify({ ...evidence, entries }, null, 2)}\n`);

  const passed = !entries.some((e) => e.status === 'fail');
  if (!keepScratch && passed) fs.rmSync(scratch, { recursive: true, force: true });
  else console.log(`agent: transcripts and workspaces kept in ${scratch}`);
  return { entries, evidence, passed };
}
