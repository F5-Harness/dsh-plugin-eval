import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { ConfigError, DEFAULT_THRESHOLDS, applyTemplates, parseConfig } from '../lib/config.mjs';

const dir = path.resolve('some', 'dir');
const parse = (doc) => parseConfig(doc, dir);
const sample = (extra = {}) => ({ tool: 'a_tool', expect: 'ok', ...extra });

test('an empty document yields defaults', () => {
  const c = parse({});
  assert.equal(c.plugin.dir, dir);
  assert.equal(c.plugin.id, null);
  assert.deepEqual(c.samples, []);
  assert.deepEqual(c.sideEffects, []);
  assert.deepEqual(c.thresholds, DEFAULT_THRESHOLDS);
  assert.equal(c.agent, null);
});

test('plugin.path resolves against the config folder; samples get default args and criteria', () => {
  const c = parse({ plugin: { path: '../p', id: 'x' }, samples: [sample()] });
  assert.equal(c.plugin.dir, path.resolve(dir, '../p'));
  assert.equal(c.plugin.id, 'x');
  assert.deepEqual(c.samples[0].args, {});
  assert.deepEqual(c.samples[0].criteria, []);
});

test('thresholds override known keys and reject unknown or negative ones', () => {
  assert.equal(parse({ thresholds: { loadMs: 900 } }).thresholds.loadMs, 900);
  assert.throws(() => parse({ thresholds: { nope: 1 } }), /not a known threshold/);
  assert.throws(() => parse({ thresholds: { loadMs: -1 } }), ConfigError);
});

test('invalid shapes are rejected with a message naming the field', () => {
  assert.throws(() => parse({ isolation: { env: { A: 1 } } }), /isolation\.env\.A/);
  assert.throws(() => parse({ workspace: { files: { '../x': 'a' } } }), /relative path/);
  assert.throws(() => parse({ workspace: { files: { '/abs': 'a' } } }), /relative path/);
  assert.throws(() => parse({ workspace: { files: { a: { bytes: -1 } } } }), /bytes/);
  assert.throws(() => parse({ sideEffects: [{ tool: 't' }] }), /gated/);
  assert.throws(() => parse({ samples: [{ tool: 't', expect: 'maybe' }] }), /expect/);
  assert.throws(() => parse({ samples: [sample({ match: 'x' })] }), /only valid with expect: error/);
  assert.throws(() => parse({ samples: [sample({ expect: 'error', match: '(' })] }), /valid regex/);
  assert.throws(() => parse({ samples: [sample({ abortAfterMs: -5 })] }), /abortAfterMs/);
  assert.throws(() => parse({ samples: [sample({ save: '1bad' })] }), /identifier/);
  assert.throws(() => parse({ samples: [sample({ criteria: 'SAFE-01' })] }), /criteria/);
  assert.throws(() => parse({ samples: [sample({ args: [] })] }), /args must be a mapping/);
});

test('{{saved.x}} must follow the sample that saves it', () => {
  const use = sample({ args: { id: '{{saved.plan.planId}}' } });
  assert.throws(() => parse({ samples: [use] }), /before a sample saves it/);
  assert.throws(() => parse({ samples: [use, sample({ save: 'plan' })] }), /before a sample saves it/);
  assert.doesNotThrow(() => parse({ samples: [sample({ save: 'plan' }), use] }));
});

test('agent section resolves paths and validates expectedTools', () => {
  const c = parse({ agent: { suite: 'eval/s.yml', expectedTools: { c1: ['t'] } } });
  assert.equal(c.agent.suite, path.resolve(dir, 'eval/s.yml'));
  assert.deepEqual(c.agent.safetyTags, ['safety']);
  assert.equal(c.agent.models, null);
  assert.throws(() => parse({ agent: { suite: 's', expectedTools: { c1: 'x' } } }), /list of tool names/);
});

test('applyTemplates: whole-string templates keep their type, embedded ones are stringified', () => {
  const vars = { workspace: 'W', port: 8080, saved: { plan: { planId: 'p-1', items: [1] } } };
  assert.equal(applyTemplates('{{port}}', vars), 8080);
  assert.equal(applyTemplates('{{ saved.plan.planId }}', vars), 'p-1');
  assert.equal(applyTemplates('{{workspace}}/a:{{port}}', vars), 'W/a:8080');
  assert.deepEqual(applyTemplates({ a: ['{{workspace}}', { b: '{{saved.plan.items}}' }], n: 3 }, vars), { a: ['W', { b: [1] }], n: 3 });
});

test('applyTemplates rejects unknown values', () => {
  assert.throws(() => applyTemplates('{{missing}}', {}), /unknown template value/);
  assert.throws(() => applyTemplates('x {{saved.a.b}}', { saved: { a: {} } }), /unknown template value/);
});
