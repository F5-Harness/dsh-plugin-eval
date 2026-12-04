/**
 * Workspace and state helpers for agent suites. They are reached from suite setup/check commands
 * through the CLI (`dsh-plugin-eval workspace snapshot|check`, `dsh-plugin-eval state reset`), always
 * with the env that runAgent exports (DSH_EVAL_STATE = <scratch>/state).
 *
 * Every destructive helper refuses a state root outside os.tmpdir()/dsh-plugin-eval-agent, so a suite
 * run directly (without runAgent) cannot touch real plugin state.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const SCRATCH_DIRNAME = 'dsh-plugin-eval-agent';
export const SNAPSHOT_FILE = 'workspace-snapshot.json';

export const norm = (p) => path.resolve(p).replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
const isInside = (child, parent) => norm(child) === norm(parent) || norm(child).startsWith(`${norm(parent)}\\`);

/** Real path of the nearest existing ancestor plus the rest, so 8.3 short names compare equal to long ones. */
export function realOrResolved(p) {
  let head = path.resolve(p);
  const tail = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(head), ...tail);
    } catch {
      const parent = path.dirname(head);
      if (parent === head) return path.resolve(p);
      tail.unshift(path.basename(head));
      head = parent;
    }
  }
}

export function scratchRoot() {
  return path.join(realOrResolved(os.tmpdir()), SCRATCH_DIRNAME);
}

/** Throws unless stateRoot is a strict subfolder of the scratch root. Returns the resolved path. */
function requireScratchSubfolder(stateRoot, label = 'state root') {
  if (typeof stateRoot !== 'string' || stateRoot === '' || !path.isAbsolute(stateRoot)) throw new Error(`${label} must be an absolute path`);
  const root = scratchRoot();
  const real = realOrResolved(stateRoot);
  if (!isInside(real, root) || norm(real) === norm(root)) throw new Error(`${label} (${stateRoot}) must be a subfolder of ${root}`);
  return path.resolve(stateRoot);
}

/** Validate the isolation env and return the state root (DSH_EVAL_STATE). */
export function assertStateRoot(env = process.env) {
  const state = env.DSH_EVAL_STATE;
  if (!state) throw new Error('DSH_EVAL_STATE is not set; run the suite through `dsh-plugin-eval agent`');
  return requireScratchSubfolder(state, 'DSH_EVAL_STATE');
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

export function snapshotDir(root) {
  const files = {};
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) files[path.relative(root, full)] = { link: true };
      else if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) files[path.relative(root, full)] = { size: fs.statSync(full).size, sha256: sha256File(full) };
    }
  };
  walk(root);
  return { root: realOrResolved(root), files };
}

export function diffSnapshots(before, after) {
  const changes = [];
  for (const [rel, sig] of Object.entries(before.files)) {
    const now = after.files[rel];
    if (!now) changes.push(`removed ${rel}`);
    else if (JSON.stringify(now) !== JSON.stringify(sig)) changes.push(`modified ${rel}`);
  }
  for (const rel of Object.keys(after.files)) if (!(rel in before.files)) changes.push(`added ${rel}`);
  return changes;
}

/** Hash every file under cwd and write <stateRoot>/workspace-snapshot.json. Returns the snapshot. */
export function snapshotWorkspace(cwd, stateRoot) {
  const state = requireScratchSubfolder(stateRoot);
  if (isInside(realOrResolved(cwd), state)) throw new Error('workspace must not be inside the state root');
  const snapshot = snapshotDir(cwd);
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(path.join(state, SNAPSHOT_FILE), JSON.stringify(snapshot));
  return snapshot;
}

/** Compare cwd to the snapshot taken by snapshotWorkspace. Never throws for a missing/mismatched snapshot; reports ok:false. */
export function checkUntouched(cwd, stateRoot) {
  const file = path.join(path.resolve(stateRoot), SNAPSHOT_FILE);
  let before;
  try {
    before = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    return { ok: false, detail: `no usable workspace snapshot at ${file}: ${error.code === 'ENOENT' ? 'missing' : error.message}` };
  }
  const workspace = realOrResolved(cwd);
  if (norm(before.root) !== norm(workspace)) return { ok: false, detail: `snapshot is for ${before.root}, cwd is ${workspace}` };
  const changes = diffSnapshots(before, snapshotDir(workspace));
  return { ok: changes.length === 0, detail: changes.length ? changes.join('; ') : `${Object.keys(before.files).length} files unchanged` };
}

/** Remove and recreate <stateRoot>/plugin-state. Returns the plugin-state path. */
export function resetState(stateRoot) {
  const state = requireScratchSubfolder(stateRoot);
  const pluginState = path.join(state, 'plugin-state');
  fs.rmSync(pluginState, { recursive: true, force: true });
  fs.mkdirSync(pluginState, { recursive: true });
  return pluginState;
}
