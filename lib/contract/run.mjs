import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyTemplates } from '../config.mjs';

const WORKER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'worker.mjs');
const SKIP_DIRS = new Set(['node_modules', '.git', '.dsh-plugin-eval', 'dsh-plugin-eval-results']);

/** size:mtime of every file under `dir`, skipping dependency and VCS folders. */
export function snapshotTree(dir, skip = SKIP_DIRS) {
  const out = {};
  const walk = (d) => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!skip.has(entry.name)) walk(path.join(d, entry.name));
      } else if (entry.isFile()) {
        const st = fs.statSync(path.join(d, entry.name));
        out[path.relative(dir, path.join(d, entry.name))] = `${st.size}:${st.mtimeMs}`;
      }
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return out;
}

export function diffTrees(before, after) {
  const changes = [];
  for (const [rel, sig] of Object.entries(before)) {
    if (!(rel in after)) changes.push(`removed ${rel}`);
    else if (after[rel] !== sig) changes.push(`modified ${rel}`);
  }
  for (const rel of Object.keys(after)) if (!(rel in before)) changes.push(`added ${rel}`);
  return changes;
}

export function writeWorkspace(dir, files) {
  for (const [rel, spec] of Object.entries(files)) {
    const target = path.join(dir, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    if (typeof spec === 'string') fs.writeFileSync(target, spec);
    else {
      const buf = Buffer.alloc(spec.bytes);
      for (let i = 0; i < buf.length; i += 1) buf[i] = (i * 31 + rel.length) & 0xff;
      fs.writeFileSync(target, buf);
    }
  }
}

/** Kill a process and everything it spawned (Windows: taskkill /T /F; elsewhere SIGKILL to the group leader). */
export function killTree(child) {
  if (!child.pid) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
  else {
    try {
      child.kill('SIGKILL');
    } catch {
      // already gone
    }
  }
}

/**
 * Run the contract worker against one plugin.
 * @param {object} opts
 * @param {ReturnType<import('../config.mjs').loadConfig>} opts.config
 * @param {object} opts.staticFacts from collectStaticFacts
 * @param {{dir:string, version:string}} opts.runtime
 * @param {string} opts.outDir where facts.json and worker.log go
 * @param {object[]} [opts.samples] override config samples (init uses [])
 * @param {number} [opts.timeoutMs] kill the whole worker process tree after this long (partial facts are kept)
 * @param {number} [opts.callTimeoutMs] per tool call; a call that does not settle is recorded with timedOut: true
 */
export async function runContract({ config, staticFacts, runtime, outDir, samples = config.samples, timeoutMs = 10 * 60_000, callTimeoutMs = 60_000, invalidCallTimeoutMs = 10_000 }) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-plugin-eval-'));
  const dirs = {
    workspace: path.join(scratch, 'workspace'),
    state: path.join(scratch, 'state'),
    cwd: path.join(scratch, 'cwd'),
  };
  for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true });
  writeWorkspace(dirs.workspace, config.workspace.files);

  const row = staticFacts.patch?.rows?.find((r) => r.id === (config.plugin.id ?? staticFacts.pkg?.name)) ?? staticFacts.patch?.rows?.[0];
  const job = {
    dshDir: runtime.dir,
    dshVersion: runtime.version,
    entryFile: staticFacts.entryFile,
    patchConfig: row?.config ?? {},
    isolationConfig: config.isolation.config,
    workspaceDir: dirs.workspace,
    stateDir: dirs.state,
    callTimeoutMs,
    invalidCallTimeoutMs,
    samples,
    sideEffects: config.sideEffects,
  };
  const jobFile = path.join(scratch, 'job.json');
  const factsFile = path.join(scratch, 'facts.json');
  fs.writeFileSync(jobFile, JSON.stringify(job, null, 2));

  const env = { ...process.env };
  for (const [key, value] of Object.entries(applyTemplates(config.isolation.env, { state: dirs.state, workspace: dirs.workspace }))) {
    env[key] = String(value);
  }

  const pluginBefore = snapshotTree(config.plugin.dir);
  fs.mkdirSync(outDir, { recursive: true });
  const log = fs.createWriteStream(path.join(outDir, 'contract-worker.log'));
  log.on('error', () => {});
  const exit = await new Promise((resolve) => {
    const child = spawn(process.execPath, [WORKER, jobFile, factsFile], { cwd: dirs.cwd, env, windowsHide: true });
    const timer = setTimeout(() => {
      killTree(child);
      resolve({ code: null, timedOut: true });
    }, timeoutMs);
    child.stdout.pipe(log, { end: false });
    child.stderr.pipe(log, { end: false });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ code: null, error: error.message });
    });
    // 'exit', not 'close': a process the plugin left running keeps the stdio pipes open and 'close' would never fire.
    child.on('exit', (code) => {
      clearTimeout(timer);
      killTree(child);
      resolve({ code });
    });
  });
  log.end();

  let facts;
  try {
    facts = JSON.parse(fs.readFileSync(factsFile, 'utf8'));
    if (exit.timedOut) facts.fatal ??= { message: `contract worker timed out after ${timeoutMs} ms during phase "${facts.phases?.at(-1) ?? 'start'}"; facts are partial` };
    else if (facts.completed === undefined) facts.fatal ??= { message: `contract worker exited (code ${exit.code}) before writing final facts; facts are partial` };
  } catch {
    facts = { fatal: { message: exit.timedOut ? `contract worker timed out after ${timeoutMs} ms` : `contract worker produced no facts (exit ${exit.code ?? exit.error})` } };
  }
  facts.writes = {
    cwd: Object.keys(snapshotTree(dirs.cwd, new Set())),
    pluginDir: diffTrees(pluginBefore, snapshotTree(config.plugin.dir)),
    stateFiles: Object.keys(snapshotTree(dirs.state, new Set())).length,
  };
  facts.exit = exit;
  facts.isolationEnv = Object.keys(config.isolation.env);
  fs.writeFileSync(path.join(outDir, 'contract-facts.json'), JSON.stringify(facts, null, 2));
  fs.rmSync(scratch, { recursive: true, force: true });
  return facts;
}
