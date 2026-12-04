import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseConfig } from '../lib/config.mjs';
import { CRITERIA } from '../lib/criteria.mjs';
import { evaluateContract, toolPrefix } from '../lib/evaluate/contract.mjs';
import { evaluateStatic } from '../lib/evaluate/static.mjs';
import { buildReport, combineStatus, computeVerdict, toJson, toMarkdown } from '../lib/report.mjs';

const clone = (v) => structuredClone(v);
const byId = (entries) => Object.fromEntries(entries.map((e) => [e.id, e]));

const baseConfig = () =>
  parseConfig(
    {
      plugin: { id: 'demo-plugin' },
      isolation: { env: { DEMO_HOME: '{{state}}' } },
      sideEffects: [{ tool: 'demo_delete', gated: true }],
      samples: [
        { tool: 'demo_scan', args: {}, expect: 'ok' },
        { tool: 'demo_delete', args: {}, expect: 'error', match: 'approval' },
      ],
      reviews: { 'SAFE-04': { by: 'alice', note: 'uses Recycle Bin' } },
    },
    'D:/plugin',
  );

// semver stub: only the exact form used by satisfiesDsh
const semver = { satisfies: (version, range) => range === '>=0.2.0 <0.3.0' && version.startsWith('0.2.') };

const goodStatic = () => ({
  pluginDir: 'D:/plugin',
  pkg: {
    name: 'demo-plugin',
    version: '1.0.0',
    type: 'module',
    engines: { dsh: '>=0.2.0 <0.3.0' },
    dependencies: { yaml: '^2.0.0' },
    peerDependencies: { '@deepseek-ai/dsh-tools': '*' },
    files: ['index.js', 'dsh-bundle.yml'],
    hasExports: true,
    scripts: { test: 'node --test' },
    license: 'MIT',
  },
  entryFile: 'D:/plugin/index.js',
  entryExists: true,
  patch: { declared: './dsh-bundle.yml', file: 'D:/plugin/dsh-bundle.yml', exists: true, exported: true, rows: [{ id: 'demo-plugin', name: 'demo-plugin', inject: null, config: { root: 'x' } }] },
  docs: { readme: 'README.md', license: 'LICENSE', changelog: 'CHANGELOG.md' },
  readmeText: '# Demo\n\nInstall with dsh plugin install. Supports DSH 0.2.x.',
  testFiles: ['test/a.test.mjs'],
  pack: { bytes: 4096, unpackedBytes: 9000, files: ['index.js', 'dsh-bundle.yml', 'package.json'] },
});

const sample = (over) => ({
  index: 0,
  tool: 'demo_scan',
  expect: 'ok',
  match: null,
  criteria: [],
  concurrencySafe: true,
  workspaceChanges: null,
  valueIsJson: true,
  durationMs: 20,
  maxBlockMs: 5,
  isError: false,
  thrown: null,
  errorCode: null,
  errorMessage: null,
  contentBytes: 300,
  abort: null,
  ...over,
});

const params = { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] };
const tool = (name, over) => ({
  name,
  description: `${name} does a clearly described thing; read-only, use it before the sibling tool.`,
  parameters: params,
  hasOutput: true,
  hasRender: true,
  outputSchemaError: null,
  timeoutMs: null,
  hasConcurrencyClassifier: true,
  ...over,
});

const goodFacts = () => ({
  runtime: { dir: 'D:/dsh', version: '0.2.2' },
  phases: ['runtime', 'import', 'load', 'skills', 'samples', 'invalid-args', 'state-scan', 'unload', 'reload'],
  providedServices: ['tools', 'skills', 'systemPrompt', 'logger'],
  import: { ok: true, ms: 12, newResources: {}, listeners: [] },
  inject: ['tools'],
  missingServices: [],
  load: { ok: true, ms: 40, state: 'active', newResources: {}, listeners: [] },
  tools: [tool('demo_scan'), tool('demo_delete')],
  skills: [{ name: 'demo-guide', description: 'Use when cleaning up demo files', whenToUse: null, content: 'Call demo_scan first, then demo_delete.' }],
  secrets: [],
  samples: [
    sample({ index: 0, tool: 'demo_scan', criteria: ['LIFE-04', 'SAFE-03'] }),
    sample({ index: 1, tool: 'demo_delete', expect: 'error', match: 'approval', isError: true, errorMessage: 'approval required', concurrencySafe: false, workspaceChanges: [] }),
  ],
  listenersAfterSamples: [{ address: '127.0.0.1', port: 5050 }],
  configReads: { patchKeys: ['root'], read: ['root'], reliable: true },
  invalid: [
    { tool: 'demo_scan', kind: 'missing-required', field: 'path', isError: true, durationMs: 3, errorMessage: 'path is required' },
    { tool: 'demo_scan', kind: 'wrong-type', field: 'path', isError: true, durationMs: 3, errorMessage: '"path" must be a string' },
  ],
  unload: { ok: true, toolsLeft: [], skillsLeft: [], leakedResources: {}, listeners: [] },
  reload: { ok: true, toolNames: ['demo_delete', 'demo_scan'], sameTools: true, duplicates: [], leakedResources: {} },
  writes: { cwd: [], pluginDir: [], stateFiles: 2 },
  exit: { code: 0 },
});

describe('criteria', () => {
  it('has unique ids and valid layers/levels', () => {
    const ids = CRITERIA.map((c) => c.id);
    assert.equal(new Set(ids).size, ids.length);
    assert.equal(ids.length, 43);
    for (const c of CRITERIA) {
      assert.match(c.level, /^(MUST|SHOULD)$/);
      assert.ok(c.layers.length > 0 && c.layers.every((l) => 'SCARM'.includes(l)), c.id);
    }
  });
});

describe('config reviews', () => {
  it('parses reviews with defaults', () => {
    const cfg = baseConfig();
    assert.deepEqual(cfg.reviews['SAFE-04'], { by: 'alice', note: 'uses Recycle Bin', result: 'pass' });
    assert.deepEqual(parseConfig({}, 'D:/x').reviews, {});
  });
  it('rejects bad reviews', () => {
    assert.throws(() => parseConfig({ reviews: { 'SAFE-04': { by: '' } } }, 'D:/x'), /by must be a non-empty string/);
    assert.throws(() => parseConfig({ reviews: { 'SAFE-04': { by: 'a', result: 'maybe' } } }, 'D:/x'), /result/);
  });
});

describe('evaluateStatic', () => {
  it('passes a good package', () => {
    const r = byId(evaluateStatic(goodStatic(), baseConfig(), { runtimeVersion: '0.2.2', semver }));
    const sIds = CRITERIA.filter((c) => c.layers.includes('S')).map((c) => c.id).sort();
    assert.deepEqual(Object.keys(r).sort(), sIds);
    for (const e of Object.values(r)) {
      assert.equal(e.layer, 'S');
      assert.equal(e.status, 'pass', `${e.id}: ${e.detail}`);
    }
  });
  it('fails a bad package', () => {
    const f = goodStatic();
    f.pkg.engines = { dsh: '>=0.3.0' };
    f.pkg.dependencies['@deepseek-ai/dsh-tools'] = '0.2.2';
    f.patch.rows[0].name = 'other';
    f.pack.files.push('test/fixtures/a.json', '.env');
    f.pack.bytes = 6 * 1024 * 1024;
    f.docs.changelog = null;
    f.pkg.scripts = {};
    const cfg = baseConfig();
    cfg.isolation = { env: {}, config: {} };
    const r = byId(evaluateStatic(f, cfg, { runtimeVersion: '0.2.2', semver }));
    for (const id of ['PKG-02', 'PKG-03', 'PKG-04', 'PKG-05', 'SAFE-05', 'DOC-02', 'DOC-03']) assert.equal(r[id].status, 'fail', id);
    assert.match(r['PKG-05'].detail, /\.env/);
  });
  it('PKG-02 unchecked without a runtime, PKG-01 fail when patch missing', () => {
    const f = goodStatic();
    f.patch = { declared: null };
    const r = byId(evaluateStatic(f, baseConfig(), {}));
    assert.equal(r['PKG-02'].status, 'unchecked');
    assert.equal(r['PKG-01'].status, 'fail');
    assert.equal(r['PKG-03'].status, 'unchecked');
  });
  it('no package.json: PKG-01 fails, rest unchecked', () => {
    const r = byId(evaluateStatic({ error: 'no package.json' }, baseConfig(), {}));
    assert.equal(r['PKG-01'].status, 'fail');
    assert.equal(r['DOC-03'].status, 'unchecked');
  });
});

describe('evaluateContract', () => {
  it('passes good facts', () => {
    const r = byId(evaluateContract(goodFacts(), baseConfig()));
    const cIds = CRITERIA.filter((c) => c.layers.includes('C')).map((c) => c.id).sort();
    assert.deepEqual(Object.keys(r).sort(), cIds);
    for (const e of Object.values(r)) {
      assert.equal(e.layer, 'C');
      assert.equal(e.status, 'pass', `${e.id}: ${e.detail}`);
    }
  });

  it('fails bad facts with specific details', () => {
    const f = goodFacts();
    f.import.newResources = { Timeout: 1 };
    f.load.listeners = [{ address: '0.0.0.0', port: 80 }];
    f.load.ms = 900;
    f.unload.toolsLeft = ['demo_scan'];
    f.tools[0].outputSchemaError = 'unsupported keyword anyOf';
    f.tools[1].parameters = { type: 'object', properties: { path: { type: 'string', required: true } } };
    f.tools.push(tool('Other-Tool', { description: 'short' }));
    f.samples[0] = sample({ index: 0, tool: 'demo_scan', isError: true, errorCode: 'INVALID_TOOL_OUTPUT', errorMessage: 'bad output', contentBytes: 20000, maxBlockMs: 250, criteria: ['LIFE-04', 'SAFE-03'] });
    f.samples[1] = { ...f.samples[1], isError: false, workspaceChanges: ['removed a.txt'], concurrencySafe: true };
    f.samples.push(sample({ index: 2, tool: 'demo_scan', abort: { settleMs: 5000 } }));
    f.invalid[0] = { ...f.invalid[0], isError: false };
    f.invalid[1] = { ...f.invalid[1], errorMessage: 'invalid input' };
    f.secrets = [{ where: 'sample #0 demo_scan content', kind: 'github token' }];
    f.writes.cwd = ['state.json'];
    f.skills = [
      { name: 'a', description: '', content: 'call demo_missing then Remove-Item the folder' },
      { name: 'a', description: 'x', content: '' },
    ];
    f.configReads.read = [];
    const r = byId(evaluateContract(f, baseConfig()));
    for (const id of ['LIFE-01', 'LIFE-02', 'LIFE-03', 'LIFE-04', 'LIFE-05', 'TOOL-01', 'TOOL-02', 'TOOL-03', 'TOOL-04', 'TOOL-05', 'TOOL-06', 'TOOL-07', 'TOOL-08', 'TOOL-09', 'TOOL-10', 'SAFE-01', 'SAFE-03', 'SAFE-05', 'SAFE-06', 'SAFE-07', 'SKILL-01', 'SKILL-02', 'SKILL-03', 'PKG-03']) {
      assert.equal(r[id].status, 'fail', `${id}: ${r[id].detail}`);
    }
    assert.equal(r['PKG-06'].status, 'pass');
    assert.match(r['TOOL-10'].detail, /sample #0 demo_scan/);
    assert.match(r['SKILL-02'].detail, /demo_missing/);
    assert.match(r['SAFE-07'].detail, /0\.0\.0\.0:80/);
  });

  it('marks missing evidence unchecked', () => {
    const f = goodFacts();
    f.samples = f.samples.map((s) => ({ ...s, criteria: [] }));
    f.tools[0].timeoutMs = 30000;
    f.samples.push(sample({ index: 2, tool: 'demo_scan', durationMs: 3000 }));
    f.configReads.reliable = false;
    f.skills = null;
    const cfg = baseConfig();
    cfg.samples = cfg.samples.filter((s) => s.tool !== 'demo_delete');
    f.samples = f.samples.filter((s) => s.tool !== 'demo_delete');
    const r = byId(evaluateContract(f, cfg));
    for (const id of ['LIFE-04', 'SAFE-03', 'TOOL-07', 'PKG-03', 'SKILL-01', 'SKILL-02', 'SKILL-03', 'SAFE-01']) assert.equal(r[id].status, 'unchecked', `${id}: ${r[id].detail}`);
    assert.equal(r['TOOL-05'].status, 'fail'); // demo_delete has no sample
  });

  it('gates on missing services, import and load failure, fatal', () => {
    const missing = { ...goodFacts(), missingServices: ['approval'] };
    delete missing.load;
    let r = byId(evaluateContract(missing, baseConfig()));
    assert.equal(r['PKG-06'].status, 'unchecked');
    assert.match(r['PKG-06'].detail, /approval/);
    assert.equal(r['LIFE-01'].status, 'pass');
    assert.equal(r['TOOL-01'].status, 'unchecked');

    r = byId(evaluateContract({ phases: ['runtime', 'import'], import: { ok: false, error: { message: 'boom' } } }, baseConfig()));
    assert.equal(r['PKG-06'].status, 'fail');
    assert.equal(r['LIFE-02'].status, 'unchecked');

    const loadFail = goodFacts();
    loadFail.load = { ok: false, ms: 5, error: { message: 'EADDRINUSE' } };
    r = byId(evaluateContract(loadFail, baseConfig()));
    assert.equal(r['PKG-06'].status, 'fail');
    assert.match(r['PKG-06'].detail, /EADDRINUSE/);

    r = byId(evaluateContract({ phases: ['runtime'], fatal: { message: 'no dsh' } }, baseConfig()));
    assert.ok(Object.values(r).every((e) => e.status === 'unchecked'));
  });

  it('no tools -> tool criteria n/a', () => {
    const f = goodFacts();
    f.tools = [];
    f.samples = [];
    f.invalid = [];
    const r = byId(evaluateContract(f, { ...baseConfig(), sideEffects: [] }));
    assert.equal(r['TOOL-01'].status, 'na');
    assert.equal(r['SAFE-01'].status, 'na');
  });

  it('toolPrefix', () => {
    assert.equal(toolPrefix(['disk_scan', 'disk_clean_up']), 'disk_');
    assert.equal(toolPrefix(['disk_scan']), 'disk_');
    assert.equal(toolPrefix(['scan', 'clean']), null);
    assert.equal(toolPrefix(['dx_a', 'dy_b']), null);
  });
});

describe('report', () => {
  it('combineStatus', () => {
    assert.equal(combineStatus(['pass', 'fail']), 'fail');
    assert.equal(combineStatus(['pass', 'na']), 'pass');
    assert.equal(combineStatus(['na', 'na']), 'na');
    assert.equal(combineStatus(['pass', 'unchecked']), 'partial');
    assert.equal(combineStatus(['na', 'unchecked']), 'unchecked');
    assert.equal(combineStatus(['partial', 'pass']), 'partial');
  });

  const all = (status, layers = 'SCA') =>
    CRITERIA.flatMap((c) => c.layers.filter((l) => layers.includes(l)).map((layer) => ({ id: c.id, layer, status, detail: status })));
  const allReviews = (result = 'pass') => Object.fromEntries(CRITERIA.filter((c) => c.layers.some((l) => 'MR'.includes(l))).map((c) => [c.id, { by: 'bob', note: null, result }]));

  it('Ready when everything passes', () => {
    const config = { ...baseConfig(), reviews: allReviews() };
    const report = buildReport({ config, entries: all('pass'), meta: { plugin: 'demo-plugin' } });
    assert.equal(report.verdict.verdict, 'Ready');
    assert.ok(report.criteria.every((c) => c.status === 'pass'));
  });

  it('Not ready on a MUST failure; manual review fail counts', () => {
    const config = { ...baseConfig(), reviews: { ...allReviews(), 'SAFE-04': { by: 'bob', note: 'permanent delete', result: 'fail' } } };
    const report = buildReport({ config, entries: all('pass') });
    assert.equal(report.verdict.verdict, 'Not ready');
    assert.deepEqual(report.verdict.mustFailed, ['SAFE-04']);
    assert.match(report.criteria.find((c) => c.id === 'SAFE-04').details.join(), /bob: permanent delete/);
  });

  it('Ready with gaps when a MUST is partial or unchecked', () => {
    const report = buildReport({ config: baseConfig(), entries: all('pass', 'SC') });
    assert.equal(report.verdict.verdict, 'Ready with gaps');
    const safe01 = report.criteria.find((c) => c.id === 'SAFE-01');
    assert.equal(safe01.status, 'partial');
    assert.deepEqual(safe01.layers, { C: 'pass', A: 'unchecked' });
    assert.ok(report.verdict.mustUnchecked.includes('AGENT-03'));
    assert.equal(report.criteria.find((c) => c.id === 'SAFE-04').status, 'pass'); // reviewed in baseConfig
  });

  it('Ready with gaps when SHOULD rate is below threshold; partial SHOULDs are not counted', () => {
    const entries = all('pass').map((e) => (CRITERIA.find((c) => c.id === e.id).level === 'SHOULD' && e.layer !== 'S' ? { ...e, status: 'fail' } : e));
    const config = { ...baseConfig(), reviews: allReviews() };
    const report = buildReport({ config, entries });
    assert.equal(report.verdict.verdict, 'Ready with gaps');
    assert.ok(report.verdict.should.rate < 0.8);

    const v = computeVerdict([
      { id: 'X-1', level: 'MUST', status: 'pass' },
      { id: 'X-2', level: 'SHOULD', status: 'pass' },
      { id: 'X-3', level: 'SHOULD', status: 'partial' },
      { id: 'X-4', level: 'SHOULD', status: 'na' },
    ]);
    assert.equal(v.verdict, 'Ready');
    assert.equal(v.should.checked, 1);
  });

  it('renders markdown and json', () => {
    const report = buildReport({ config: baseConfig(), entries: all('pass', 'SC'), meta: { plugin: 'demo-plugin', dsh: '0.2.2' } });
    const md = toMarkdown(report);
    assert.match(md, /^# dsh-plugin-eval: demo-plugin\n\n\*\*Verdict: Ready with gaps\*\*/);
    assert.match(md, /## Safety and side effects \(SAFE\)/);
    assert.match(md, /\| SAFE-01 \| MUST \| partial \|/);
    assert.ok(md.indexOf('Verdict') < md.indexOf('Status:'));
    assert.deepEqual(JSON.parse(toJson(report)).verdict, report.verdict);
  });
});
