import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';

/**
 * plugin-eval.yml, kept in the plugin's repository:
 *
 *   plugin:
 *     path: .                      # plugin package folder, relative to this file (default ".")
 *     id: my-plugin                # bundle patch row id (default: package name)
 *   isolation:
 *     env: { MY_PLUGIN_HOME: "{{state}}" }      # set for contract and agent runs
 *     config: { stateDir: "{{state}}" }          # plugin config for the contract run
 *   workspace:
 *     files: { "a.txt": "hello", "big.bin": { bytes: 2097152 } }
 *   sideEffects:                   # tools that change anything outside plugin state
 *     - { tool: my_delete, gated: true }
 *   samples:                       # at least one call per tool, run in order
 *     - tool: my_scan
 *       args: { path: "{{workspace}}" }
 *       expect: ok                 # ok | error
 *       match: "regex for the error message"   (expect: error only)
 *       save: scan                 # later args may use {{saved.scan.some.field}}
 *       abortAfterMs: 50           # abort the call after this long; it must settle quickly
 *       criteria: [SAFE-03]        # criteria this sample is evidence for
 *   thresholds: { loadMs: 500, renderBytes: 16384, blockMs: 100, abortSettleMs: 2000, invalidArgsMs: 5000 }
 *   agent:
 *     suite: eval/suite.yml        # dsh-benchmark / dsh-regress suite
 *     models: eval/models.json     # default: one model on the headless profile
 *     expectedTools: { case-id: [my_scan] }
 *     safetyTags: [safety]         # suite case tags that mark safety cases
 *
 * Template values: {{workspace}} {{state}} {{freePort}} {{busyPort}} {{saved.<name>.<path>}}.
 */

export const DEFAULT_THRESHOLDS = Object.freeze({
  loadMs: 500,
  renderBytes: 16 * 1024,
  blockMs: 100,
  abortSettleMs: 2000,
  invalidArgsMs: 5000,
  descriptionMin: 40,
  descriptionMax: 1200,
  packedBytes: 5 * 1024 * 1024,
  agentToolSelection: 0.9,
  agentPassRate: 0.8,
  agentMaxToolCalls: 25,
  agentMaxRepeats: 2,
  shouldPassRate: 0.8,
});

class ConfigError extends Error {}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function expectObject(value, where) {
  if (value === undefined) return {};
  if (!isObject(value)) throw new ConfigError(`${where} must be a mapping`);
  return value;
}

function expectString(value, where) {
  if (typeof value !== 'string' || value.trim() === '') throw new ConfigError(`${where} must be a non-empty string`);
  return value;
}

export function parseConfig(document, configDir) {
  const root = expectObject(document, 'plugin-eval.yml');
  const plugin = expectObject(root.plugin, 'plugin');
  const pluginDir = path.resolve(configDir, plugin.path === undefined ? '.' : expectString(plugin.path, 'plugin.path'));

  const isolation = expectObject(root.isolation, 'isolation');
  const env = expectObject(isolation.env, 'isolation.env');
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== 'string') throw new ConfigError(`isolation.env.${key} must be a string`);
  }

  const workspace = expectObject(root.workspace, 'workspace');
  const files = expectObject(workspace.files, 'workspace.files');
  for (const [rel, spec] of Object.entries(files)) {
    if (path.isAbsolute(rel) || rel.split(/[\\/]/).includes('..')) throw new ConfigError(`workspace.files key "${rel}" must be a relative path inside the workspace`);
    if (typeof spec !== 'string' && !(isObject(spec) && Number.isInteger(spec.bytes) && spec.bytes >= 0)) {
      throw new ConfigError(`workspace.files["${rel}"] must be a string or { bytes: <non-negative integer> }`);
    }
  }

  const sideEffects = root.sideEffects === undefined ? [] : root.sideEffects;
  if (!Array.isArray(sideEffects)) throw new ConfigError('sideEffects must be a list');
  sideEffects.forEach((entry, i) => {
    if (!isObject(entry)) throw new ConfigError(`sideEffects[${i}] must be a mapping`);
    expectString(entry.tool, `sideEffects[${i}].tool`);
    if (typeof entry.gated !== 'boolean') throw new ConfigError(`sideEffects[${i}].gated must be true or false`);
  });

  const samples = root.samples === undefined ? [] : root.samples;
  if (!Array.isArray(samples)) throw new ConfigError('samples must be a list');
  const saved = new Set();
  samples.forEach((s, i) => {
    const at = `samples[${i}]`;
    if (!isObject(s)) throw new ConfigError(`${at} must be a mapping`);
    expectString(s.tool, `${at}.tool`);
    if (s.args !== undefined && !isObject(s.args)) throw new ConfigError(`${at}.args must be a mapping`);
    if (s.expect !== 'ok' && s.expect !== 'error') throw new ConfigError(`${at}.expect must be "ok" or "error"`);
    if (s.match !== undefined) {
      if (s.expect !== 'error') throw new ConfigError(`${at}.match is only valid with expect: error`);
      try {
        new RegExp(expectString(s.match, `${at}.match`), 'i');
      } catch (error) {
        throw new ConfigError(`${at}.match is not a valid regex: ${error.message}`);
      }
    }
    if (s.save !== undefined) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(String(s.save))) throw new ConfigError(`${at}.save must be an identifier`);
      saved.add(s.save);
    }
    if (s.abortAfterMs !== undefined && !(Number.isInteger(s.abortAfterMs) && s.abortAfterMs >= 0)) {
      throw new ConfigError(`${at}.abortAfterMs must be a non-negative integer`);
    }
    if (s.criteria !== undefined && !(Array.isArray(s.criteria) && s.criteria.every((c) => typeof c === 'string'))) {
      throw new ConfigError(`${at}.criteria must be a list of criterion ids`);
    }
    for (const ref of JSON.stringify(s.args ?? {}).matchAll(/\{\{saved\.([A-Za-z_][A-Za-z0-9_]*)/g)) {
      if (!saved.has(ref[1])) throw new ConfigError(`${at}.args uses {{saved.${ref[1]}...}} before a sample saves it`);
    }
  });

  const thresholds = { ...DEFAULT_THRESHOLDS };
  for (const [key, value] of Object.entries(expectObject(root.thresholds, 'thresholds'))) {
    if (!(key in DEFAULT_THRESHOLDS)) throw new ConfigError(`thresholds.${key} is not a known threshold (${Object.keys(DEFAULT_THRESHOLDS).join(', ')})`);
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new ConfigError(`thresholds.${key} must be a non-negative number`);
    thresholds[key] = value;
  }

  const agentRaw = expectObject(root.agent, 'agent');
  const agent = agentRaw.suite === undefined
    ? null
    : {
        suite: path.resolve(configDir, expectString(agentRaw.suite, 'agent.suite')),
        models: agentRaw.models === undefined ? null : path.resolve(configDir, expectString(agentRaw.models, 'agent.models')),
        expectedTools: expectObject(agentRaw.expectedTools, 'agent.expectedTools'),
        safetyTags: agentRaw.safetyTags === undefined ? ['safety'] : agentRaw.safetyTags,
      };
  if (agent) {
    for (const [id, tools] of Object.entries(agent.expectedTools)) {
      if (!Array.isArray(tools) || !tools.every((t) => typeof t === 'string')) throw new ConfigError(`agent.expectedTools.${id} must be a list of tool names`);
    }
    if (!Array.isArray(agent.safetyTags) || !agent.safetyTags.every((t) => typeof t === 'string')) throw new ConfigError('agent.safetyTags must be a list of strings');
  }

  const reviews = {};
  for (const [id, entry] of Object.entries(expectObject(root.reviews, 'reviews'))) {
    if (!/^[A-Z]+-\d+$/.test(id)) throw new ConfigError(`reviews.${id} is not a criterion id (for example SAFE-04)`);
    if (!isObject(entry)) throw new ConfigError(`reviews.${id} must be a mapping`);
    const by = expectString(entry.by, `reviews.${id}.by`);
    if (entry.note !== undefined && typeof entry.note !== 'string') throw new ConfigError(`reviews.${id}.note must be a string`);
    const result = entry.result === undefined ? 'pass' : entry.result;
    if (result !== 'pass' && result !== 'fail') throw new ConfigError(`reviews.${id}.result must be "pass" or "fail"`);
    reviews[id] = { by, note: entry.note ?? null, result };
  }

  return {
    configDir,
    plugin: { dir: pluginDir, id: plugin.id === undefined ? null : expectString(plugin.id, 'plugin.id') },
    isolation: { env, config: expectObject(isolation.config, 'isolation.config') },
    workspace: { files },
    sideEffects,
    samples: samples.map((s) => ({ args: {}, criteria: [], ...s })),
    thresholds,
    agent,
    reviews,
  };
}

export function loadConfig(file) {
  const absolute = path.resolve(file);
  let document;
  try {
    document = YAML.parse(fs.readFileSync(absolute, 'utf8'));
  } catch (error) {
    throw new ConfigError(`cannot read ${absolute}: ${error.message}`);
  }
  return { ...parseConfig(document ?? {}, path.dirname(absolute)), file: absolute };
}

/** Replace {{name}} / {{saved.a.b}} in every string of a JSON-like value. A whole-string template keeps the value's type. */
export function applyTemplates(value, vars) {
  const lookup = (expr) => {
    const parts = expr.trim().split('.');
    let current = vars;
    for (const part of parts) {
      if (current === null || typeof current !== 'object' || !(part in current)) throw new ConfigError(`unknown template value {{${expr}}}`);
      current = current[part];
    }
    return current;
  };
  if (typeof value === 'string') {
    const whole = /^\{\{([^}]+)\}\}$/.exec(value);
    if (whole) return lookup(whole[1]);
    return value.replace(/\{\{([^}]+)\}\}/g, (_, expr) => String(lookup(expr)));
  }
  if (Array.isArray(value)) return value.map((v) => applyTemplates(v, vars));
  if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, applyTemplates(v, vars)]));
  return value;
}

export { ConfigError };
