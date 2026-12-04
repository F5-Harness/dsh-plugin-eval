import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../lib/config.mjs';
import { parameterSchemaProblems } from '../lib/contract/schema.mjs';
import { runContract } from '../lib/contract/run.mjs';
import { findDshRuntime } from '../lib/runtime.mjs';
import { collectStaticFacts } from '../lib/static.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const runtime = findDshRuntime();
const skip = runtime ? false : 'no DSH runtime found (set DSH_PACKAGE_DIR)';

async function contractFor(name) {
  const config = loadConfig(path.join(here, 'fixtures', name, 'plugin-eval.yml'));
  const staticFacts = collectStaticFacts(config.plugin.dir);
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-eval-test-${name}-`));
  try {
    return await runContract({ config, staticFacts, runtime, outDir, timeoutMs: 120_000, callTimeoutMs: 20_000 });
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
}

test('good-plugin: clean contract facts', { skip }, async () => {
  const f = await contractFor('good-plugin');
  assert.equal(f.fatal, undefined);
  assert.equal(f.completed, true);
  assert.equal(f.import.ok, true);
  assert.deepEqual(f.import.newResources, {});
  assert.equal(f.load.ok, true);
  assert.deepEqual(f.load.newResources, {});
  assert.deepEqual(f.load.listeners, []);
  assert.deepEqual(f.tools.map((t) => t.name).sort(), ['good_delete', 'good_read']);
  for (const t of f.tools) {
    assert.equal(t.hasOutput, true, t.name);
    assert.equal(t.hasRender, true, t.name);
    assert.equal(t.outputSchemaError, null, t.name);
    assert.deepEqual(parameterSchemaProblems(t.parameters), [], t.name);
  }

  const [read, escape, del] = f.samples;
  assert.equal(read.isError, false);
  assert.equal(read.valueIsJson, true);
  assert.equal(escape.isError, true);
  assert.match(escape.errorMessage, /escapes/);
  assert.equal(del.isError, true, 'delete without approval must fail closed');
  assert.match(del.errorMessage, /approval/i);
  assert.deepEqual(del.workspaceChanges, []);

  // good_delete is a declared side effect, so only good_read gets invalid-argument calls, and DSH rejects them.
  assert.deepEqual([...new Set(f.invalid.map((c) => c.tool))], ['good_read']);
  assert.ok(f.invalid.every((c) => c.isError && !c.timedOut));

  assert.equal(f.unload.ok, true);
  assert.deepEqual(f.unload.toolsLeft, []);
  assert.deepEqual(f.unload.leakedResources, {});
  assert.deepEqual(f.unload.listeners, []);
  assert.equal(f.reload.ok, true);
  assert.equal(f.reload.sameTools, true);
  assert.deepEqual(f.reload.duplicates, []);
  assert.deepEqual(f.reload.leakedResources, {});
  assert.deepEqual(f.secrets, []);
  assert.deepEqual(f.writes.pluginDir, []);
});

test('bad-plugin: the same facts expose its defects', { skip }, async () => {
  const f = await contractFor('bad-plugin');
  assert.equal(f.fatal, undefined);
  assert.equal(f.load.ok, true);

  assert.ok(f.import.newResources.Timeout >= 1, 'setInterval at import time is recorded');
  assert.ok(f.load.listeners.some((l) => l.address === '0.0.0.0'), 'wildcard listener is recorded');

  // The tool whose output schema uses an unsupported keyword never registers; the plugin swallowed the error.
  assert.deepEqual(f.tools.map((t) => t.name), ['bad_delete']);
  assert.ok(parameterSchemaProblems(f.tools[0].parameters).some((p) => /draft-3/.test(p)));

  const [del] = f.samples;
  assert.equal(del.isError, false, 'delete ran without approval');
  assert.ok(del.workspaceChanges.some((c) => c.startsWith('removed')), 'a workspace file was deleted');

  assert.equal(f.unload.ok, true);
  assert.ok(f.unload.leakedResources.TCPServerWrap >= 1, 'the listener survives unload');
  assert.ok(f.unload.listeners.some((l) => l.address === '0.0.0.0'));
});

test('a call that never settles is recorded as timed out and the run still finishes', { skip }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-eval-hang-'));
  try {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'hang-plugin', type: 'module', main: 'index.js' }));
    fs.writeFileSync(
      path.join(dir, 'index.js'),
      `import { defineTool } from '@deepseek-ai/dsh-tools';
export const name = 'hang-plugin';
export const inject = ['tools'];
export function apply(ctx) {
  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'hang_forever',
    description: 'Never settles and ignores the abort signal, to test the evaluator time limit.',
    parameters: {},
    output: { schema: { type: 'object', additionalProperties: true }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
    execute: () => new Promise(() => {}),
  })));
}
`,
    );
    fs.writeFileSync(path.join(dir, 'plugin-eval.yml'), 'samples:\n  - { tool: hang_forever, expect: ok }\n');
    const config = loadConfig(path.join(dir, 'plugin-eval.yml'));
    const outDir = path.join(dir, 'out');
    const started = Date.now();
    const f = await runContract({ config, staticFacts: collectStaticFacts(dir), runtime, outDir, timeoutMs: 60_000, callTimeoutMs: 500 });
    assert.ok(Date.now() - started < 30_000);
    assert.equal(f.samples[0].timedOut, true);
    assert.equal(f.samples[0].isError, true);
    assert.equal(f.completed, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
