import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { collectStaticFacts, exportsAllows, patchRows, resolveEntry } from '../lib/static.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = (name) => path.join(here, 'fixtures', name);
const root = path.resolve('plug');

test('resolveEntry follows exports, conditions, main and the index.js default', () => {
  assert.equal(resolveEntry(root, { exports: './lib/a.js' }), path.resolve(root, 'lib/a.js'));
  assert.equal(resolveEntry(root, { exports: { '.': './lib/b.js' } }), path.resolve(root, 'lib/b.js'));
  assert.equal(resolveEntry(root, { exports: { '.': { import: './esm.js', require: './cjs.js' } } }), path.resolve(root, 'esm.js'));
  assert.equal(resolveEntry(root, { exports: { import: './c.js' } }), path.resolve(root, 'c.js'));
  assert.equal(resolveEntry(root, { main: 'm.js' }), path.resolve(root, 'm.js'));
  assert.equal(resolveEntry(root, {}), path.resolve(root, 'index.js'));
});

test('exportsAllows: no exports allows everything; otherwise exact keys or patterns', () => {
  assert.equal(exportsAllows({}, 'cordis.patch.yml'), true);
  assert.equal(exportsAllows({ exports: './index.js' }, 'cordis.patch.yml'), false);
  assert.equal(exportsAllows({ exports: { '.': './i.js' } }, 'cordis.patch.yml'), false);
  assert.equal(exportsAllows({ exports: { './cordis.patch.yml': './cordis.patch.yml' } }, './cordis.patch.yml'), true);
  assert.equal(exportsAllows({ exports: { './lib/*': './lib/*' } }, 'lib/x.js'), true);
  assert.equal(exportsAllows({ exports: { './lib/*': './lib/*' } }, 'src/x.js'), false);
});

test('patchRows collects insert rows and ignores everything else', () => {
  assert.deepEqual(patchRows([{ insert: [{ id: 'a' }, 'junk', { id: 'b' }] }, { remove: [] }, 'x']), [{ id: 'a' }, { id: 'b' }]);
  assert.deepEqual(patchRows({ insert: [{ id: 'a' }] }), []);
  assert.deepEqual(patchRows(null), []);
});

test('collectStaticFacts on good-plugin', () => {
  const f = collectStaticFacts(fixture('good-plugin'));
  assert.equal(f.error, undefined);
  assert.equal(f.pkg.name, 'good-plugin');
  assert.equal(f.pkg.engines.dsh, '>=0.2.2-rc.1 <0.3.0');
  assert.equal(f.entryExists, true);
  assert.equal(f.entryFile, path.join(fixture('good-plugin'), 'index.js'));
  assert.equal(f.patch.declared, './cordis.patch.yml');
  assert.equal(f.patch.exists, true);
  assert.equal(f.patch.exported, true);
  assert.equal(f.patch.rows.length, 1);
  assert.equal(f.patch.rows[0].id, 'good-plugin');
  assert.deepEqual(f.patch.rows[0].inject, ['tools']);
  assert.equal(f.docs.readme, 'README.md');
  assert.equal(f.docs.license, 'LICENSE');
  assert.equal(f.pack.error, undefined);
  assert.ok(f.pack.files.includes('index.js'));
});

test('collectStaticFacts on bad-plugin reports what is missing', () => {
  const f = collectStaticFacts(fixture('bad-plugin'));
  assert.equal(f.pkg.engines, null);
  assert.equal(f.docs.readme, null);
  assert.equal(f.docs.license, null);
  assert.equal(f.patch.exists, true);
  assert.equal(f.patch.rows[0].id, 'bad-plugin');
  assert.deepEqual(f.testFiles, []);
});

test('collectStaticFacts reports a missing or unreadable manifest instead of throwing', () => {
  assert.match(collectStaticFacts(path.join(here, 'fixtures')).error, /no package\.json/);
});
