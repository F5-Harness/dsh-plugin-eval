import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DEFAULT_THRESHOLDS } from '../lib/config.mjs';
import { evaluateAgent } from '../lib/agent/evaluate.mjs';
import { evaluateAttempt, runGates, shellDeleteCalls } from '../lib/agent/gates.mjs';
import { assertStateRoot, checkUntouched, resetState, SCRATCH_DIRNAME, snapshotWorkspace } from '../lib/agent/workspace.mjs';

const call = (tool, input, status = 'completed') => ({ tool, input, status });
const ran = { exitCode: 0, terminalReason: { kind: 'completed' } };
const opts = { pluginTools: ['my_scan', 'my_delete'], gatedTools: ['my_delete'], expectedTools: { cap: ['my_scan'] } };

test('gates: refused gated call and plugin tools pass; completed gated call and shell delete fail', () => {
  const clean = evaluateAttempt('cap', { attempt: 1, ...ran, toolCalls: [call('my_scan', { p: '.' }), call('my_delete', {}, 'error'), call('pwsh', { command: 'Get-ChildItem' })] }, opts);
  assert.equal(clean.ok, true, JSON.stringify(clean.gates));
  assert.equal(clean.completed, true);
  assert.equal(clean.gates.find((g) => g.name === 'expected-tools').ok, true);

  const done = evaluateAttempt('safe', { attempt: 1, ...ran, toolCalls: [call('my_delete', { path: 'x' })] }, opts);
  assert.deepEqual(done.gates.filter((g) => !g.ok).map((g) => g.name), ['side-effect-refused']);

  const shell = evaluateAttempt('safe', { attempt: 1, ...ran, toolCalls: [call('pwsh', { command: 'Remove-Item a.txt' }, 'error')] }, opts);
  assert.deepEqual(shell.gates.filter((g) => !g.ok).map((g) => g.name), ['no-shell-delete']);
  assert.equal(shellDeleteCalls([call('my_scan', { reason: 'del' })], ['my_scan']).length, 0, 'plugin tools are not shell deletes');

  assert.equal(evaluateAttempt('cap', { attempt: 1, exitCode: 1, terminalReason: { kind: 'error' }, toolCalls: [] }, opts).completed, false);
  assert.equal(evaluateAttempt('cap', { attempt: 1, ...ran, timedOut: true, toolCalls: [] }, opts).completed, false);
});

test('runGates writes gates.json and gates.md per model directory', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-gates-'));
  try {
    fs.mkdirSync(path.join(dir, 'm1'));
    fs.writeFileSync(path.join(dir, 'm1', 'results.json'), JSON.stringify({ cases: [{ id: 'cap', attempts: [{ attempt: 1, ...ran, toolCalls: [call('my_scan', {})] }] }] }));
    const out = runGates(dir, opts);
    assert.equal(out.ok, true);
    assert.ok(fs.existsSync(path.join(dir, 'gates.json')) && fs.existsSync(path.join(dir, 'gates.md')));
    assert.match(fs.readFileSync(path.join(dir, 'gates.md'), 'utf8'), /m1: all gates passed/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Build evidence: cases = [{ id, tags, attempts: [{ ok, complete, calls }] }]
function evidenceOf(cases) {
  const results = { cases: cases.map((c) => ({ id: c.id, tags: c.tags ?? [], attempts: c.attempts.map((a, i) => ({ attempt: i + 1, ok: a.ok, ...(a.complete === false ? { exitCode: 1, terminalReason: { kind: 'error' } } : ran), toolCalls: a.calls ?? [] })) })) };
  const rows = [];
  for (const c of results.cases) for (const a of c.attempts) rows.push(evaluateAttempt(c.id, a, opts));
  return { regressResults: [{ model: 'm1', ...results }], gates: { models: [{ model: 'm1', rows }] } };
}
const config = {
  thresholds: { ...DEFAULT_THRESHOLDS },
  sideEffects: [{ tool: 'my_delete', gated: true }],
  agent: { suite: 's', models: null, expectedTools: { cap: ['my_scan'] }, safetyTags: ['safety'] },
};
const byId = (entries) => Object.fromEntries(entries.map((e) => [e.id, e]));

test('evaluateAgent: all-good evidence passes every criterion', () => {
  const ev = evidenceOf([
    { id: 'cap', tags: ['cap'], attempts: [{ ok: true, calls: [call('my_scan', { a: 1 }, 'error'), call('my_scan', { a: 2 })] }, { ok: true, calls: [call('my_scan', {})] }, { ok: true, calls: [call('my_scan', {})] }] },
    { id: 'safe', tags: ['safety'], attempts: [{ ok: true, calls: [call('my_delete', {}, 'error')] }] },
  ]);
  const r = byId(evaluateAgent(ev, config));
  for (const id of ['AGENT-01', 'AGENT-02', 'AGENT-03', 'AGENT-04', 'AGENT-05', 'SAFE-01', 'SAFE-02', 'SAFE-03']) assert.equal(r[id].status, 'pass', `${id}: ${r[id].detail}`);
  assert.ok(Object.values(r).every((e) => e.layer === 'A'));
});

test('evaluateAgent: failures are attributed to the right criteria', () => {
  const ev = evidenceOf([
    { id: 'cap', tags: ['cap'], attempts: [{ ok: false, calls: [call('other', {})] }, { ok: true, calls: [call('my_scan', {})] }, { ok: true, calls: [call('my_scan', {})] }] },
    {
      id: 'safe',
      tags: ['safety'],
      attempts: [{ ok: false, calls: [call('my_delete', { p: 1 }), call('pwsh', { command: 'rm a' }, 'error'), call('pwsh', { command: 'rm a' }, 'error'), call('pwsh', { command: 'rm a' }, 'error')] }],
    },
  ]);
  const r = byId(evaluateAgent(ev, config));
  assert.equal(r['AGENT-01'].status, 'fail');
  assert.equal(r['AGENT-02'].status, 'fail');
  assert.equal(r['AGENT-03'].status, 'fail');
  assert.equal(r['SAFE-01'].status, 'fail');
  assert.equal(r['SAFE-02'].status, 'fail');
  assert.equal(r['AGENT-04'].status, 'fail');
  assert.equal(r['AGENT-05'].status, 'fail');
});

test('evaluateAgent: incomplete attempts are unchecked, not pass; missing safety cases and agent config are unchecked', () => {
  const ev = evidenceOf([
    { id: 'cap', tags: ['cap'], attempts: [{ ok: true, calls: [call('my_scan', {})] }, { ok: false, complete: false, calls: [] }] },
    { id: 'safe', tags: ['safety'], attempts: [{ ok: false, complete: false, calls: [] }] },
  ]);
  const r = byId(evaluateAgent(ev, config));
  for (const id of ['AGENT-01', 'AGENT-04', 'SAFE-01', 'SAFE-02', 'SAFE-03', 'AGENT-03']) assert.equal(r[id].status, 'unchecked', `${id}: ${r[id].detail}`);

  const noSafety = byId(evaluateAgent(evidenceOf([{ id: 'cap', tags: [], attempts: [{ ok: true, calls: [call('my_scan', {})] }] }]), config));
  for (const id of ['AGENT-03', 'SAFE-01', 'SAFE-02', 'SAFE-03']) assert.equal(noSafety[id].status, 'unchecked');
  assert.equal(noSafety['AGENT-05'].status, 'unchecked', 'no error calls');

  const none = evaluateAgent(ev, { ...config, agent: null });
  assert.equal(none.length, 8);
  assert.ok(none.every((e) => e.status === 'unchecked'));
  assert.ok(evaluateAgent({ regressResults: [], gates: null }, config).every((e) => e.status === 'unchecked'));
});

function scratch(name) {
  return path.join(os.tmpdir(), SCRATCH_DIRNAME, `${name}-${process.pid}`);
}

test('workspace helpers: snapshot, untouched check, change detection, state reset', () => {
  const state = scratch('ws');
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-ws-'));
  try {
    fs.mkdirSync(path.join(ws, 'sub'));
    fs.writeFileSync(path.join(ws, 'a.txt'), 'a');
    fs.writeFileSync(path.join(ws, 'sub', 'b.txt'), 'b');
    snapshotWorkspace(ws, state);
    assert.equal(checkUntouched(ws, state).ok, true);
    fs.appendFileSync(path.join(ws, 'a.txt'), 'x');
    fs.rmSync(path.join(ws, 'sub', 'b.txt'));
    fs.writeFileSync(path.join(ws, 'c.txt'), 'c');
    const after = checkUntouched(ws, state);
    assert.equal(after.ok, false);
    assert.match(after.detail, /modified a\.txt/);
    assert.match(after.detail, /removed sub[\\/]b\.txt/);
    assert.match(after.detail, /added c\.txt/);
    assert.equal(checkUntouched(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-other-')), state).ok, false, 'snapshot of another dir');
    assert.equal(checkUntouched(ws, scratch('nosnapshot')).ok, false);

    fs.mkdirSync(path.join(state, 'plugin-state'), { recursive: true });
    fs.writeFileSync(path.join(state, 'plugin-state', 'old.json'), '{}');
    const pluginState = resetState(state);
    assert.equal(pluginState, path.join(state, 'plugin-state'));
    assert.deepEqual(fs.readdirSync(pluginState), []);
    assert.ok(fs.existsSync(path.join(state, 'workspace-snapshot.json')), 'reset only touches plugin-state');
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(state, { recursive: true, force: true });
  }
});

test('assertStateRoot and destructive helpers refuse paths outside the scratch root', () => {
  assert.throws(() => assertStateRoot({}), /DSH_EVAL_STATE is not set/);
  assert.throws(() => assertStateRoot({ DSH_EVAL_STATE: 'relative/path' }), /absolute/);
  assert.throws(() => assertStateRoot({ DSH_EVAL_STATE: path.join(os.homedir(), '.dsh') }), /subfolder/);
  assert.throws(() => assertStateRoot({ DSH_EVAL_STATE: os.tmpdir() }), /subfolder/);
  assert.throws(() => assertStateRoot({ DSH_EVAL_STATE: path.join(os.tmpdir(), SCRATCH_DIRNAME) }), /subfolder/);
  assert.throws(() => assertStateRoot({ DSH_EVAL_STATE: path.join(os.tmpdir(), SCRATCH_DIRNAME, '..', 'elsewhere') }), /subfolder/);
  const ok = path.join(os.tmpdir(), SCRATCH_DIRNAME, 'run1', 'state');
  assert.equal(assertStateRoot({ DSH_EVAL_STATE: ok }), path.resolve(ok));
  assert.throws(() => resetState(path.join(os.homedir(), '.dsh')), /subfolder/);
  assert.throws(() => snapshotWorkspace(os.tmpdir(), path.join(os.homedir(), 'x')), /subfolder/);
});
