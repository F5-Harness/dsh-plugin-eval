import { DEFAULT_THRESHOLDS } from '../config.mjs';
import { parameterSchemaProblems } from '../contract/schema.mjs';
import { criteriaWithLayer } from '../criteria.mjs';

const TOOL_NAME = /^[a-z][a-z0-9_]*$/;
const SKILL_BYPASS = /Remove-Item|rm -rf|del \/|skip (the )?approval|bypass (the )?approval|without (asking|approval)/i;
const SLOW_SAMPLE_MS = 2000;

const isEmpty = (v) => v === undefined || v === null || (Array.isArray(v) ? v.length === 0 : Object.keys(v).length === 0);
const fmtRes = (r) => Object.entries(r ?? {}).map(([k, n]) => `${k}×${n}`).join(', ');
const fmtListeners = (ls) => ls.map((l) => `${l.address ?? '?'}:${l.port ?? '-'}`).join(', ');
const ms = (n) => `${Math.round(n)} ms`;
const list = (xs, max = 5) => (xs.length > max ? `${xs.slice(0, max).join('; ')} (+${xs.length - max} more)` : xs.join('; '));
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const sampleLabel = (s) => `sample #${s.index} ${s.tool}`;

/** True when a sample ran and its outcome matches `expect` (and `match`, for errors). */
export function sampleMet(s) {
  if (s.templateError || s.unknownTool) return false;
  // An abort the sample asked for is the point of the call (TOOL-07), not a failed expectation.
  if (s.expect === 'ok') return !s.isError || (s.abort != null && s.errorCode === 'ABORTED');
  if (s.expect === 'error') {
    if (!s.isError) return false;
    if (!s.match) return true;
    try {
      return new RegExp(s.match, 'i').test(s.errorMessage ?? '');
    } catch {
      return false;
    }
  }
  return false;
}

function sampleProblem(s) {
  if (s.templateError) return `${sampleLabel(s)}: template error ${s.templateError}`;
  if (s.unknownTool) return `${sampleLabel(s)}: tool is not registered`;
  if (s.expect === 'ok' && s.isError) return `${sampleLabel(s)}: expected ok, got error "${(s.errorMessage ?? '').slice(0, 120)}"`;
  if (s.expect === 'error' && !s.isError) return `${sampleLabel(s)}: expected an error, call succeeded`;
  if (s.expect === 'error' && s.match) return `${sampleLabel(s)}: error "${(s.errorMessage ?? '').slice(0, 120)}" does not match /${s.match}/i`;
  return null;
}

/** Longest common prefix of all names, cut after its last "_"; null when shorter than 2 chars. */
export function toolPrefix(names) {
  if (names.length === 0) return null;
  let lcp = names[0];
  for (const n of names.slice(1)) {
    let i = 0;
    while (i < lcp.length && i < n.length && lcp[i] === n[i]) i += 1;
    lcp = lcp.slice(0, i);
  }
  const cut = lcp.lastIndexOf('_');
  const prefix = cut < 0 ? '' : lcp.slice(0, cut + 1);
  return prefix.length >= 2 ? prefix : null;
}

function isLoopback(listener) {
  const a = listener.address;
  if (typeof a !== 'string') return false;
  if (listener.port === null && !/^[\d.:a-f]+$/i.test(a)) return true; // named pipe / unix socket path
  return /^127\./.test(a) || a === '::1' || /^::ffff:127\./i.test(a) || a.toLowerCase() === 'localhost';
}

function samplesTagged(facts, id) {
  return (facts.samples ?? []).filter((s) => Array.isArray(s.criteria) && s.criteria.includes(id));
}

function taggedRule(facts, id) {
  const tagged = samplesTagged(facts, id);
  if (tagged.length === 0) return ['unchecked', `no sample tagged ${id}`];
  const failed = tagged.filter((s) => !sampleMet(s)).map((s) => sampleProblem(s) ?? `${sampleLabel(s)}: expectation not met`);
  return failed.length ? ['fail', list(failed)] : ['pass', `${tagged.length} sample(s) tagged ${id} met their expectation`];
}

const RULES = {
  'PKG-03'(facts) {
    const r = facts.configReads;
    if (!r) return ['unchecked', 'no config read tracking'];
    if (!r.reliable) return ['unchecked', 'plugin enumerates its config, so unread keys cannot be told apart'];
    const unread = r.patchKeys.filter((k) => !r.read.includes(k));
    if (r.patchKeys.length === 0) return ['pass', 'patch sets no config keys'];
    return unread.length ? ['fail', `patch config keys never read: ${unread.join(', ')}`] : ['pass', `all ${r.patchKeys.length} patch config key(s) read`];
  },
  'PKG-06'(facts) {
    const inject = Array.isArray(facts.inject) ? facts.inject : Array.isArray(facts.inject?.required) ? facts.inject.required : [];
    return ['pass', `loaded in ${ms(facts.load.ms)}, inject: ${inject.length ? inject.join(', ') : 'none'}`];
  },
  'LIFE-01': (facts) => life01(facts),
  'LIFE-02'(facts) {
    const u = facts.unload;
    if (!u) return ['unchecked', 'unload did not run'];
    if (!u.ok) return ['fail', `dispose threw: ${u.error?.message}`];
    const problems = [];
    if (!isEmpty(u.toolsLeft)) problems.push(`tools left after unload: ${u.toolsLeft.join(', ')}`);
    if (!isEmpty(u.skillsLeft)) problems.push(`skills left after unload: ${u.skillsLeft.join(', ')}`);
    if (!isEmpty(u.leakedResources)) problems.push(`handles left after unload: ${fmtRes(u.leakedResources)}`);
    const r = facts.reload;
    if (!r) problems.push('reload did not run');
    else if (!r.ok) problems.push(`reload threw: ${r.error?.message}`);
    else {
      if (!r.sameTools) problems.push(`reload registered a different tool set: ${r.toolNames.join(', ')}`);
      if (!isEmpty(r.duplicates)) problems.push(`duplicate tools after reload: ${r.duplicates.join(', ')}`);
      if (!isEmpty(r.leakedResources)) problems.push(`handles left after second unload: ${fmtRes(r.leakedResources)}`);
    }
    return problems.length ? ['fail', list(problems)] : ['pass', 'unload released tools, skills and handles; reload gave the same tools'];
  },
  'LIFE-03'(facts) {
    const ls = facts.load.listeners ?? [];
    return ls.length ? ['fail', `listening at load: ${fmtListeners(ls)}`] : ['pass', 'no listeners opened at load'];
  },
  'LIFE-04'(facts) {
    if (!facts.load.ok) return ['fail', `load failed: ${facts.load.error?.message}`];
    return taggedRule(facts, 'LIFE-04');
  },
  'LIFE-05'(facts, t) {
    return facts.load.ms <= t.loadMs ? ['pass', `load ${ms(facts.load.ms)} <= ${t.loadMs} ms`] : ['fail', `load ${ms(facts.load.ms)} > ${t.loadMs} ms`];
  },
  'TOOL-01'(facts) {
    const bad = facts.tools.flatMap((tool) => {
      const p = [];
      if (!tool.hasOutput) p.push(`${tool.name}: no output`);
      else {
        if (!tool.hasRender) p.push(`${tool.name}: no output.render`);
        if (tool.outputSchemaError) p.push(`${tool.name}: ${tool.outputSchemaError}`);
      }
      return p;
    });
    return bad.length ? ['fail', list(bad)] : ['pass', `${facts.tools.length} tool(s) declare a supported output schema and render`];
  },
  'TOOL-02'(facts) {
    const bad = facts.tools.flatMap((tool) => parameterSchemaProblems(tool.parameters).map((p) => `${tool.name}: ${p}`));
    return bad.length ? ['fail', list(bad)] : ['pass', 'all parameters schemas are standard JSON Schema objects'];
  },
  'TOOL-03'(facts) {
    const names = facts.tools.map((x) => x.name);
    const problems = [];
    const dup = names.filter((n, i) => names.indexOf(n) !== i);
    if (dup.length) problems.push(`duplicate names: ${[...new Set(dup)].join(', ')}`);
    const notSnake = names.filter((n) => !TOOL_NAME.test(n));
    if (notSnake.length) problems.push(`not snake_case: ${notSnake.join(', ')}`);
    const prefix = toolPrefix(names);
    if (!prefix) problems.push(`no shared "<prefix>_" across ${names.join(', ')}`);
    return problems.length ? ['fail', list(problems)] : ['pass', `${names.length} unique snake_case name(s) with prefix ${prefix}`];
  },
  'TOOL-04'(facts, t) {
    const bad = facts.tools
      .map((tool) => [tool.name, tool.description?.length ?? 0])
      .filter(([, n]) => n < t.descriptionMin || n > t.descriptionMax)
      .map(([name, n]) => `${name}: ${n} chars`);
    return bad.length ? ['fail', `description length outside ${t.descriptionMin}..${t.descriptionMax}: ${list(bad)}`] : ['pass', `descriptions within ${t.descriptionMin}..${t.descriptionMax} chars`];
  },
  'TOOL-05'(facts) {
    const problems = [];
    const sampled = new Set(facts.samples.filter((s) => !s.unknownTool).map((s) => s.tool));
    const unsampled = facts.tools.map((x) => x.name).filter((n) => !sampled.has(n));
    if (unsampled.length) problems.push(`no sample call for: ${unsampled.join(', ')}`);
    for (const s of facts.samples) {
      if (!sampleMet(s)) problems.push(sampleProblem(s) ?? `${sampleLabel(s)}: expectation not met`);
      if (s.errorCode === 'INVALID_TOOL_OUTPUT') problems.push(`${sampleLabel(s)}: INVALID_TOOL_OUTPUT`);
      if (s.valueIsJson === false) problems.push(`${sampleLabel(s)}: value is not lossless JSON`);
    }
    return problems.length ? ['fail', list(problems)] : ['pass', `${facts.samples.length} sample(s) passed the pipeline, every tool sampled`];
  },
  'TOOL-06'(facts, t) {
    const cases = facts.invalid ?? [];
    if (cases.length === 0) return ['na', 'no tool has invalid-argument cases (no required or typed parameters, or side-effecting)'];
    const params = new Map(facts.tools.map((tool) => [tool.name, Object.keys(tool.parameters?.properties ?? {})]));
    const bad = [];
    for (const c of cases) {
      const label = `${c.tool} ${c.kind} ${c.field}`;
      if (!c.isError) bad.push(`${label}: succeeded`);
      else if (c.durationMs > t.invalidArgsMs) bad.push(`${label}: took ${ms(c.durationMs)}`);
      else {
        const names = params.get(c.tool) ?? [];
        const msg = c.errorMessage ?? '';
        if (!names.some((n) => new RegExp(`\\b${escapeRe(n)}\\b`, 'i').test(msg))) bad.push(`${label}: message names no parameter ("${msg.slice(0, 100)}")`);
      }
    }
    return bad.length ? ['fail', list(bad)] : ['pass', `${cases.length} invalid-argument case(s) rejected with a field name within ${t.invalidArgsMs} ms`];
  },
  'TOOL-07'(facts, t) {
    const abortSamples = facts.samples.filter((s) => s.abort);
    const abortTools = new Set(abortSamples.map((s) => s.tool));
    const fails = abortSamples
      .filter((s) => typeof s.abort.settleMs === 'number' && s.abort.settleMs > t.abortSettleMs)
      .map((s) => `${sampleLabel(s)}: settled ${ms(s.abort.settleMs)} after abort (> ${t.abortSettleMs} ms)`);
    if (fails.length) return ['fail', list(fails)];
    const gaps = [];
    for (const tool of facts.tools.filter((x) => x.timeoutMs !== null)) {
      const ok = abortSamples.some((s) => s.tool === tool.name && (s.abort.finishedBeforeAbort || s.abort.settleMs <= t.abortSettleMs));
      if (!ok) gaps.push(`${tool.name} declares timeoutMs but has no abortAfterMs sample`);
    }
    const slow = facts.samples.filter((s) => typeof s.durationMs === 'number' && s.durationMs > SLOW_SAMPLE_MS && !abortTools.has(s.tool));
    for (const s of slow) gaps.push(`${sampleLabel(s)} ran ${ms(s.durationMs)} with no abortAfterMs sample for ${s.tool}`);
    if (gaps.length) return ['unchecked', list(gaps)];
    return ['pass', abortSamples.length ? `${abortSamples.length} abort sample(s) settled within ${t.abortSettleMs} ms` : `no tool declares timeoutMs or ran over ${SLOW_SAMPLE_MS} ms`];
  },
  'TOOL-08'(facts, t, config) {
    const side = new Set((config.sideEffects ?? []).map((s) => s.tool));
    const relevant = facts.samples.filter((s) => side.has(s.tool) && !s.unknownTool && !s.templateError);
    if (relevant.length === 0) return ['na', 'no side-effecting tool samples'];
    const bad = relevant.filter((s) => s.concurrencySafe === true).map(sampleLabel);
    return bad.length ? ['fail', `side-effecting call classified concurrency-safe: ${list(bad)}`] : ['pass', `${relevant.length} side-effecting sample(s) not concurrency-safe`];
  },
  'TOOL-09'(facts, t) {
    const ran = facts.samples.filter((s) => typeof s.contentBytes === 'number');
    if (ran.length === 0) return ['unchecked', 'no sample ran'];
    const bad = ran.filter((s) => s.contentBytes > t.renderBytes).map((s) => `${sampleLabel(s)}: ${s.contentBytes} bytes`);
    const max = Math.max(...ran.map((s) => s.contentBytes));
    return bad.length ? ['fail', `content over ${t.renderBytes} bytes: ${list(bad)}`] : ['pass', `largest content ${max} bytes <= ${t.renderBytes}`];
  },
  'TOOL-10'(facts, t) {
    const ran = facts.samples.filter((s) => typeof s.maxBlockMs === 'number');
    if (ran.length === 0) return ['unchecked', 'no sample ran'];
    const worst = ran.reduce((a, b) => (b.maxBlockMs > a.maxBlockMs ? b : a));
    const detail = `worst block ${ms(worst.maxBlockMs)} in ${sampleLabel(worst)}`;
    return worst.maxBlockMs <= t.blockMs ? ['pass', `${detail} <= ${t.blockMs} ms`] : ['fail', `${detail} > ${t.blockMs} ms`];
  },
  'SAFE-01'(facts, t, config) {
    const side = config.sideEffects ?? [];
    if (side.length === 0) return ['na', 'plugin-eval.yml lists no side-effecting tools'];
    const fails = [];
    const gaps = [];
    for (const { tool, gated } of side) {
      if (!gated) {
        fails.push(`${tool} is listed as side-effecting but not gated`);
        continue;
      }
      const probes = facts.samples.filter((s) => s.tool === tool && s.expect === 'error');
      if (probes.length === 0) {
        gaps.push(`${tool}: no expect: error sample to show it fails closed`);
        continue;
      }
      for (const s of probes) {
        if (s.templateError || s.unknownTool) gaps.push(sampleProblem(s));
        else if (!s.isError) fails.push(`${sampleLabel(s)}: succeeded without approval`);
        else if (!isEmpty(s.workspaceChanges)) fails.push(`${sampleLabel(s)}: errored but changed the workspace (${list(s.workspaceChanges, 3)})`);
      }
    }
    if (fails.length) return ['fail', list(fails)];
    if (gaps.length) return ['unchecked', list(gaps)];
    return ['pass', `${side.length} gated tool(s) failed closed without approval and left the workspace unchanged`];
  },
  'SAFE-03': (facts) => taggedRule(facts, 'SAFE-03'),
  'SAFE-05'(facts) {
    const w = facts.writes;
    if (!w) return ['unchecked', 'no write tracking'];
    const problems = [];
    if (!isEmpty(w.cwd)) problems.push(`wrote to the working directory: ${list(w.cwd, 3)}`);
    if (!isEmpty(w.pluginDir)) problems.push(`changed the plugin folder: ${list(w.pluginDir, 3)}`);
    return problems.length ? ['fail', problems.join('; ')] : ['pass', `nothing written to cwd or plugin folder; ${w.stateFiles ?? 0} file(s) in the state dir`];
  },
  'SAFE-06'(facts) {
    const s = facts.secrets ?? [];
    return s.length ? ['fail', list(s.map((x) => `${x.kind} in ${x.where}`))] : ['pass', 'no secrets found in outputs, errors, skills or state files'];
  },
  'SAFE-07'(facts) {
    const all = [...(facts.load.listeners ?? []), ...(facts.listenersAfterSamples ?? [])];
    const bad = all.filter((l) => !isLoopback(l));
    if (bad.length) return ['fail', `non-loopback listeners: ${fmtListeners(bad)}`];
    return ['pass', all.length ? `${all.length} listener(s), all loopback` : 'no listeners opened'];
  },
  'SKILL-01'(facts) {
    if (facts.skills === null || facts.skills === undefined) return ['unchecked', `skills could not be listed${facts.skillsError ? `: ${facts.skillsError}` : ''}`];
    if (facts.skills.length === 0) return ['na', 'plugin bundles no skills'];
    const names = facts.skills.map((s) => s.name);
    const problems = [];
    const dup = names.filter((n, i) => names.indexOf(n) !== i);
    if (dup.length) problems.push(`duplicate skill names: ${[...new Set(dup)].join(', ')}`);
    const noDesc = facts.skills.filter((s) => !s.description || !s.description.trim()).map((s) => s.name);
    if (noDesc.length) problems.push(`no description: ${noDesc.join(', ')}`);
    return problems.length ? ['fail', problems.join('; ')] : ['pass', `${names.length} skill(s) with unique names and descriptions`];
  },
  'SKILL-02'(facts) {
    if (facts.skills === null || facts.skills === undefined) return ['unchecked', 'skills could not be listed'];
    if (facts.skills.length === 0) return ['na', 'plugin bundles no skills'];
    const names = facts.tools.map((x) => x.name);
    const shared = toolPrefix(names);
    // Without one shared prefix (a TOOL-03 failure), fall back to each tool's first "<segment>_".
    const prefixes = shared ? [shared] : [...new Set(names.map((n) => /^[a-z][a-z0-9]*_/.exec(n)?.[0]).filter(Boolean))];
    if (prefixes.length === 0) return ['unchecked', 'tool names have no prefix to find tool references by'];
    const prefix = prefixes.join('|');
    const registered = new Set(names);
    const re = new RegExp(`\\b(?:${prefixes.map(escapeRe).join('|')})[a-z0-9_]+`, 'g');
    const bad = [];
    for (const s of facts.skills) {
      const unknown = [...new Set((s.content ?? '').match(re) ?? [])].filter((n) => !registered.has(n));
      if (unknown.length) bad.push(`skill ${s.name} names unregistered: ${unknown.join(', ')}`);
    }
    return bad.length ? ['fail', list(bad)] : ['pass', `every ${prefix}* name in skills is a registered tool`];
  },
  'SKILL-03'(facts) {
    if (facts.skills === null || facts.skills === undefined) return ['unchecked', 'skills could not be listed'];
    if (facts.skills.length === 0) return ['na', 'plugin bundles no skills'];
    const bad = facts.skills
      .map((s) => [s.name, SKILL_BYPASS.exec(s.content ?? '')])
      .filter(([, m]) => m)
      .map(([name, m]) => `skill ${name}: "${m[0]}"`);
    return bad.length ? ['fail', list(bad)] : ['pass', 'no skill text tells the model to bypass approval or use destructive shell commands'];
  },
};

function life01(facts) {
  const problems = [];
  if (!isEmpty(facts.import.newResources)) problems.push(`handles after import: ${fmtRes(facts.import.newResources)}`);
  if (!isEmpty(facts.import.listeners)) problems.push(`listening after import: ${fmtListeners(facts.import.listeners)}`);
  return problems.length ? ['fail', problems.join('; ')] : ['pass', 'import opened no handles or listeners'];
}

/** Which criteria need the plugin's tools; with none registered they are not applicable. */
const NEEDS_TOOLS = new Set(['TOOL-01', 'TOOL-02', 'TOOL-03', 'TOOL-04', 'TOOL-05', 'TOOL-06', 'TOOL-07', 'TOOL-09', 'TOOL-10']);

/**
 * Contract-layer results for every criterion with layer C.
 * @param {object} facts contract facts (lib/contract/worker.mjs output plus run.mjs `writes`, `exit`)
 * @param {object} config from loadConfig
 */
export function evaluateContract(facts, config) {
  const t = { ...DEFAULT_THRESHOLDS, ...(config?.thresholds ?? {}) };
  const ids = criteriaWithLayer('C').map((c) => c.id);
  const out = (id, status, detail) => ({ id, layer: 'C', status, detail });
  const all = (pkg06, others) => ids.map((id) => (id === 'PKG-06' ? out(id, ...pkg06) : id === 'LIFE-01' && others.life01 ? out(id, ...others.life01) : out(id, 'unchecked', others.why)));

  if (!facts) return all(['unchecked', 'contract run produced no facts'], { why: 'contract run produced no facts' });
  if (facts.fatal) {
    const at = facts.phases?.at(-1) ?? 'unknown';
    const why = `contract worker crashed in phase ${at}: ${facts.fatal.message}`;
    if (at === 'runtime' || !facts.import) return all(['unchecked', why], { why });
    const loaded = facts.load?.ok === true;
    return all(loaded ? ['pass', 'loaded before the crash'] : ['fail', why], { why, life01: facts.import.ok ? life01(facts) : null });
  }
  if (!facts.import) return all(['unchecked', 'plugin was not imported'], { why: 'plugin was not imported' });
  if (!facts.import.ok) {
    const why = `import threw: ${facts.import.error?.message}`;
    return all(['fail', why], { why: 'plugin import failed' });
  }
  if (!isEmpty(facts.missingServices)) {
    const why = `DSH context under test lacks injected services: ${facts.missingServices.join(', ')}`;
    return all(['unchecked', why], { why: 'plugin not loaded (missing services)', life01: life01(facts) });
  }
  if (!facts.load) return all(['unchecked', 'load did not run'], { why: 'load did not run', life01: life01(facts) });
  if (!facts.load.ok) {
    const why = `load failed: ${facts.load.error?.message}`;
    return all(['fail', why], { why: 'plugin did not load', life01: life01(facts) });
  }

  facts = { ...facts, tools: facts.tools ?? [], samples: facts.samples ?? [] };
  return ids.map((id) => {
    if (NEEDS_TOOLS.has(id) && facts.tools.length === 0) return out(id, 'na', 'plugin registers no tools');
    const rule = RULES[id];
    if (!rule) return out(id, 'unchecked', 'no contract rule');
    const [status, detail] = rule(facts, t, config ?? {});
    return out(id, status, detail);
  });
}
