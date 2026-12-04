/**
 * Contract worker: runs in its own process (spawned by lib/contract/run.mjs) so module routing,
 * resource accounting and anything the plugin leaves behind stay out of the evaluator.
 *
 * It only collects facts; lib/contract/evaluate.mjs turns them into criterion results.
 * Usage: node worker.mjs <job.json> <facts.json>
 */
import fs from 'node:fs';
import module from 'node:module';
import net from 'node:net';
import path from 'node:path';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { applyTemplates } from '../config.mjs';
import { CONFIG_CANARY, invalidCases, isLosslessJson, trackConfigReads } from './schema.mjs';

const [jobFile, factsFile] = process.argv.slice(2);
const job = JSON.parse(fs.readFileSync(jobFile, 'utf8'));
const facts = { runtime: { dir: job.dshDir, version: job.dshVersion }, phases: [] };
const log = (message) => process.stderr.write(`[worker ${new Date().toISOString()}] ${message}
`);
const flush = () => {
  try {
    fs.writeFileSync(factsFile, JSON.stringify(facts, null, 2));
  } catch {
    // the final write below reports a failure through the exit code
  }
};
const phase = (name) => {
  facts.phases.push(name);
  log(`phase ${name}`);
  flush();
};
const CALL_TIMEOUT_MS = Number.isFinite(job.callTimeoutMs) && job.callTimeoutMs > 0 ? job.callTimeoutMs : 60_000;

// Route every @deepseek-ai/* import (ESM and require) to the installed DSH, as DSH does for profile plugins.
const DSH_PARENT = pathToFileURL(path.join(job.dshDir, 'package.json')).href;
const dshRequire = module.createRequire(DSH_PARENT);
module.registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('@deepseek-ai/')) {
      // require(): the CommonJS resolver ignores parentURL, so resolve against the DSH install explicitly.
      if (context.conditions?.includes('require')) {
        try {
          return { url: pathToFileURL(dshRequire.resolve(specifier)).href, shortCircuit: true };
        } catch {
          // fall through to the default resolution
        }
      }
      return nextResolve(specifier, { ...context, parentURL: DSH_PARENT });
    }
    return nextResolve(specifier, context);
  },
});

const SIGNIFICANT = new Set([
  'Timeout',
  'TCPServerWrap',
  'TCPSocketWrap',
  'TCPWRAP',
  'FSEventWrap',
  'StatWatcher',
  'ProcessWrap',
  'PipeServerWrap',
  'UDPWrap',
  'SignalWrap',
]);

const settle = (ms = 50) => new Promise((resolve) => setTimeout(resolve, ms));

function resources() {
  const counts = {};
  for (const type of process.getActiveResourcesInfo()) {
    if (SIGNIFICANT.has(type)) counts[type] = (counts[type] ?? 0) + 1;
  }
  return counts;
}

function delta(after, before) {
  const out = {};
  for (const [type, n] of Object.entries(after)) {
    const d = n - (before[type] ?? 0);
    if (d > 0) out[type] = d;
  }
  return out;
}

let harnessServers = [];
function listeners() {
  const handles = typeof process._getActiveHandles === 'function' ? process._getActiveHandles() : [];
  return handles
    .filter((h) => h instanceof net.Server && h.listening && !harnessServers.includes(h))
    .map((h) => {
      const a = h.address();
      return typeof a === 'string' ? { address: a, port: null } : { address: a?.address ?? null, port: a?.port ?? null };
    });
}

function listen(port) {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

function errorInfo(error) {
  return { message: error instanceof Error ? error.message : String(error), stack: error instanceof Error ? error.stack : undefined };
}

function contentText(content) {
  if (!Array.isArray(content)) return '';
  return content.map((b) => (b?.type === 'text' && typeof b.text === 'string' ? b.text : JSON.stringify(b))).join('\n');
}

// ---- secrets: record where and which kind, never the value ----
const SECRET_PATTERNS = [
  ['openai-style key', /\bsk-[A-Za-z0-9_-]{20,}/],
  ['github token', /\bgh[pousr]_[A-Za-z0-9]{30,}/],
  ['aws access key', /\bAKIA[0-9A-Z]{16}\b/],
  ['slack token', /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ['private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
];
const SECRET_ENV = Object.entries(process.env)
  .filter(([k, v]) => /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL)/i.test(k) && typeof v === 'string' && v.length >= 8)
  .map(([k, v]) => [k, v]);
facts.secrets = [];
function scanSecrets(text, where) {
  if (!text) return;
  for (const [kind, re] of SECRET_PATTERNS) if (re.test(text)) facts.secrets.push({ where, kind });
  for (const [name, value] of SECRET_ENV) if (text.includes(value)) facts.secrets.push({ where, kind: `value of env ${name}` });
}

function snapshot(dir) {
  const out = {};
  const walk = (d) => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) walk(full);
      else {
        const st = fs.statSync(full);
        out[path.relative(dir, full)] = `${st.size}:${st.mtimeMs}`;
      }
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return out;
}

function diff(before, after) {
  const changes = [];
  for (const [rel, sig] of Object.entries(before)) {
    if (!(rel in after)) changes.push(`removed ${rel}`);
    else if (after[rel] !== sig) changes.push(`modified ${rel}`);
  }
  for (const rel of Object.keys(after)) if (!(rel in before)) changes.push(`added ${rel}`);
  return changes;
}

async function main() {
  phase('runtime');
  const [{ Context }, systemPrompt, tools, skill, executor] = await Promise.all([
    import('@deepseek-ai/cordis'),
    import('@deepseek-ai/dsh-system-prompt'),
    import('@deepseek-ai/dsh-tools'),
    import('@deepseek-ai/dsh-skill'),
    import('@deepseek-ai/dsh-tool-executor-native'),
  ]);
  const { assertSupportedJsonSchema } = tools;

  const freeServer = await listen(0);
  const freePort = freeServer.address().port;
  await new Promise((resolve) => freeServer.close(resolve));
  const busy = await listen(0);
  harnessServers = [busy];
  const vars = { workspace: job.workspaceDir, state: job.stateDir, freePort, busyPort: busy.address().port, saved: {} };

  const ctx = new Context();
  for (const fork of [
    ctx.plugin(systemPrompt.default, { personaPrefix: '' }),
    ctx.plugin(tools.default),
    ctx.plugin(skill.default),
    ctx.plugin(executor.default ?? executor),
  ]) {
    await fork;
  }
  await settle();
  const provided = ['tools', 'skills', 'systemPrompt', 'approval', 'logger'].filter((n) => {
    try {
      return ctx.get(n) !== undefined;
    } catch {
      return false;
    }
  });
  facts.providedServices = provided;
  const baseTools = new Set(ctx.tools.definitions().map((d) => d.name));
  const baseSkills = new Set((await ctx.skills.list()).map((s) => s.name));
  const r0 = resources();

  phase('import');
  let mod;
  const t0 = performance.now();
  try {
    mod = await import(pathToFileURL(job.entryFile).href);
    facts.import = { ok: true, ms: performance.now() - t0 };
  } catch (error) {
    facts.import = { ok: false, ms: performance.now() - t0, error: errorInfo(error) };
    return;
  }
  await settle();
  facts.import.newResources = delta(resources(), r0);
  facts.import.listeners = listeners();

  const candidate = mod.default && (typeof mod.default === 'function' || typeof mod.default.apply === 'function') ? mod.default : mod;
  const inject = candidate.inject ?? mod.inject;
  const required = Array.isArray(inject) ? inject : Array.isArray(inject?.required) ? inject.required : [];
  facts.inject = inject ?? null;
  facts.missingServices = required.filter((name) => !provided.includes(name));
  if (facts.missingServices.length > 0) return;

  phase('load');
  const pluginConfig = applyTemplates({ ...job.patchConfig, ...job.isolationConfig }, vars);
  const tracked = trackConfigReads(pluginConfig);
  const rBeforeLoad = resources();
  const t1 = performance.now();
  let fiber;
  try {
    fiber = ctx.plugin(candidate, tracked.proxy);
    await fiber;
    await settle();
    facts.load = { ok: true, ms: performance.now() - t1, state: fiber.state ?? null };
  } catch (error) {
    facts.load = { ok: false, ms: performance.now() - t1, error: errorInfo(error) };
    return;
  }

  const definitions = ctx.tools.definitions().filter((d) => !baseTools.has(d.name));
  facts.load.newResources = delta(resources(), rBeforeLoad);
  facts.load.listeners = listeners();
  if (definitions.length === 0 && fiber.state !== undefined && !/active|loaded/i.test(String(fiber.state))) {
    facts.load.ok = false;
    facts.load.error = { message: `plugin fiber is in state ${fiber.state} and registered no tools` };
  }

  facts.tools = definitions.map((d) => {
    let outputSchemaError = null;
    try {
      if (!d.output || typeof d.output !== 'object') throw new Error('output is missing');
      assertSupportedJsonSchema(d.output.schema);
    } catch (error) {
      outputSchemaError = errorInfo(error).message;
    }
    return {
      name: d.name,
      description: typeof d.description === 'string' ? d.description : null,
      parameters: d.parameters ?? null,
      hasOutput: Boolean(d.output && typeof d.output === 'object'),
      hasRender: typeof d.output?.render === 'function',
      outputSchemaError,
      timeoutMs: typeof d.timeoutMs === 'number' ? d.timeoutMs : null,
      hasConcurrencyClassifier: typeof d.isConcurrencySafe === 'function',
    };
  });
  const byName = new Map(definitions.map((d) => [d.name, d]));

  phase('skills');
  try {
    const summaries = (await ctx.skills.list()).filter((s) => !baseSkills.has(s.name));
    facts.skills = [];
    for (const s of summaries) {
      const full = await ctx.skills.get(s.name);
      facts.skills.push({ name: s.name, description: s.description ?? '', whenToUse: s.whenToUse ?? null, content: full?.content ?? '' });
      scanSecrets(full?.content, `skill ${s.name}`);
    }
  } catch (error) {
    facts.skills = null;
    facts.skillsError = errorInfo(error).message;
  }

  phase('samples');
  const sideEffect = new Map(job.sideEffects.map((s) => [s.tool, s]));
  let seq = 0;
  const call = async (name, args, { abortAfterMs, timeoutMs = CALL_TIMEOUT_MS } = {}) => {
    const controller = new AbortController();
    const timeoutController = new AbortController();
    const signal = AbortSignal.any([controller.signal, timeoutController.signal]);
    let hardTimer = null;
    let timedOut = false;
    const hardTimeout = new Promise((resolve) => {
      hardTimer = setTimeout(() => {
        timedOut = true;
        timeoutController.abort(new Error(`dsh-plugin-eval: call exceeded ${timeoutMs} ms`));
        // give a cooperative tool a moment to settle, then stop waiting for it
        setTimeout(() => resolve('timeout'), 1000).unref?.();
      }, timeoutMs);
    });
    const histogram = monitorEventLoopDelay({ resolution: 10 });
    let abortedAt = null;
    let abortTimer = null;
    if (abortAfterMs !== undefined) {
      abortTimer = setTimeout(() => {
        abortedAt = performance.now();
        controller.abort(new Error('dsh-plugin-eval abort test'));
      }, abortAfterMs);
    }
    histogram.enable();
    const started = performance.now();
    let outcome;
    try {
      const raced = await Promise.race([
        ctx.tools.execute({
          calls: [{ type: 'tool-call', id: `eval-${++seq}`, name, arguments: JSON.stringify(args) }],
          signal,
        }),
        hardTimeout,
      ]);
      outcome = raced === 'timeout' ? { thrown: { message: `call did not settle within ${timeoutMs} ms (+1000 ms after abort)` } } : { result: raced.results[0]?.result };
    } catch (error) {
      outcome = { thrown: errorInfo(error) };
    }
    clearTimeout(hardTimer);
    const ended = performance.now();
    histogram.disable();
    if (abortTimer) clearTimeout(abortTimer);
    const r = outcome.result;
    if (process.env.DSH_EVAL_RAW) log(`RAW ${name} ${JSON.stringify(r)?.slice(0, 600)}`);
    const text = contentText(r?.content);
    // ctx.tools.execute resolves { isError, content, value } and does not throw for a tool that returns normally.
    // A value of { ok: false, code, error } is a soft error: the plugin reports failure while isError stays false.
    const v = r?.value;
    const softError = v !== null && typeof v === 'object' && !Array.isArray(v) && v.ok === false;
    const dshIsError = outcome.thrown ? true : r?.isError === true;
    return {
      durationMs: ended - started,
      maxBlockMs: Math.max(0, histogram.max / 1e6 - 10),
      timedOut,
      isError: dshIsError || softError,
      dshIsError,
      softError,
      thrown: outcome.thrown ?? null,
      errorCode: r?.error?.info?.code ?? r?.error?.code ?? (softError && typeof v.code === 'string' ? v.code : null),
      errorMessage: outcome.thrown?.message ?? r?.error?.message ?? (softError && typeof v.error === 'string' ? v.error : null) ?? (r?.isError ? text.slice(0, 2000) : null),
      value: r?.value,
      contentBytes: Buffer.byteLength(text, 'utf8'),
      contentText: text,
      abort: abortAfterMs === undefined ? null : abortedAt === null ? { finishedBeforeAbort: true } : { settleMs: ended - abortedAt },
    };
  };

  fs.mkdirSync(job.workspaceDir, { recursive: true });
  facts.samples = [];
  for (const [index, sample] of job.samples.entries()) {
    let args;
    try {
      args = applyTemplates(sample.args ?? {}, vars);
    } catch (error) {
      facts.samples.push({ index, tool: sample.tool, templateError: errorInfo(error).message });
      continue;
    }
    const def = byName.get(sample.tool);
    if (!def) {
      facts.samples.push({ index, tool: sample.tool, unknownTool: true });
      continue;
    }
    let concurrencySafe = null;
    if (typeof def.isConcurrencySafe === 'function') {
      try {
        concurrencySafe = def.isConcurrencySafe(args) === true;
      } catch {
        concurrencySafe = false;
      }
    }
    log(`sample #${index} ${sample.tool}`);
    const before = sideEffect.has(sample.tool) ? snapshot(job.workspaceDir) : null;
    const result = await call(sample.tool, args, { abortAfterMs: sample.abortAfterMs });
    log(`sample #${index} ${sample.tool} -> ${result.timedOut ? 'TIMEOUT' : result.isError ? 'error' : 'ok'} in ${Math.round(result.durationMs)} ms`);
    const workspaceChanges = before ? diff(before, snapshot(job.workspaceDir)) : null;
    scanSecrets(JSON.stringify(result.value ?? null), `sample #${index} ${sample.tool} value`);
    scanSecrets(result.contentText, `sample #${index} ${sample.tool} content`);
    scanSecrets(result.errorMessage, `sample #${index} ${sample.tool} error`);
    if (sample.save && !result.isError) vars.saved[sample.save] = result.value;
    const { contentText: _text, value, ...kept } = result;
    facts.samples.push({
      index,
      tool: sample.tool,
      expect: sample.expect,
      match: sample.match ?? null,
      criteria: sample.criteria ?? [],
      concurrencySafe,
      workspaceChanges,
      valueIsJson: isLosslessJson(value),
      ...kept,
    });
    flush();
  }
  facts.listenersAfterSamples = listeners();

  facts.configReads = {
    patchKeys: Object.keys(job.patchConfig),
    read: [...tracked.read].filter((k) => k !== CONFIG_CANARY),
    reliable: !tracked.read.has(CONFIG_CANARY),
  };

  phase('invalid-args');
  facts.invalid = [];
  const invalidTimeout = Math.min(CALL_TIMEOUT_MS, job.invalidCallTimeoutMs ?? 10_000);
  for (const def of definitions) {
    if (sideEffect.has(def.name)) continue;
    for (const testCase of invalidCases(def.parameters)) {
      const result = await call(def.name, testCase.args, { timeoutMs: invalidTimeout });
      facts.invalid.push({
        tool: def.name,
        kind: testCase.kind,
        field: testCase.field,
        isError: result.isError,
        softError: result.softError,
        timedOut: result.timedOut,
        durationMs: result.durationMs,
        errorMessage: result.errorMessage?.slice(0, 500) ?? null,
      });
    }
  }

  phase('state-scan');
  for (const [rel] of Object.entries(snapshot(job.stateDir))) {
    const file = path.join(job.stateDir, rel);
    if (fs.statSync(file).size <= 5 * 1024 * 1024) scanSecrets(fs.readFileSync(file, 'utf8'), `state file ${rel}`);
  }

  phase('unload');
  const pluginToolNames = definitions.map((d) => d.name).sort();
  try {
    await fiber.dispose();
    await settle(150);
    const left = ctx.tools.definitions().map((d) => d.name).filter((n) => pluginToolNames.includes(n));
    const skillsLeft = (await ctx.skills.list()).map((s) => s.name).filter((n) => !baseSkills.has(n));
    facts.unload = { ok: true, toolsLeft: left, skillsLeft, leakedResources: delta(resources(), rBeforeLoad), listeners: listeners() };
  } catch (error) {
    facts.unload = { ok: false, error: errorInfo(error) };
    return;
  }

  phase('reload');
  try {
    const again = ctx.plugin(candidate, pluginConfig);
    await again;
    await settle();
    const names = ctx.tools.definitions().map((d) => d.name).filter((n) => !baseTools.has(n));
    const duplicates = names.filter((n, i) => names.indexOf(n) !== i);
    facts.reload = { ok: true, toolNames: [...new Set(names)].sort(), sameTools: JSON.stringify([...new Set(names)].sort()) === JSON.stringify(pluginToolNames), duplicates };
    await again.dispose();
    await settle(150);
    facts.reload.leakedResources = delta(resources(), rBeforeLoad);
  } catch (error) {
    facts.reload = { ok: false, error: errorInfo(error) };
  }
}

try {
  await main();
} catch (error) {
  facts.fatal = errorInfo(error);
  log(`fatal ${facts.fatal.message}`);
}
facts.completed = !facts.fatal;
flush();
process.exit(0);
