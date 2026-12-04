import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/** Resolve the `.` export (or `main`, or index.js) of a package to an absolute file. */
export function resolveEntry(pluginDir, pkg) {
  const pick = (target) => {
    if (typeof target === 'string') return target;
    if (isObject(target)) return pick(target.import ?? target.node ?? target.default ?? target.require);
    return undefined;
  };
  let rel;
  if (pkg.exports !== undefined) {
    const root = typeof pkg.exports === 'string' || !Object.keys(pkg.exports).some((k) => k.startsWith('.')) ? pkg.exports : pkg.exports['.'];
    rel = pick(root);
  }
  rel ??= pkg.main ?? 'index.js';
  return path.resolve(pluginDir, rel);
}

/** True when `exports` (if present) lets a consumer import `./<rel>`. */
export function exportsAllows(pkg, rel) {
  if (pkg.exports === undefined) return true;
  if (typeof pkg.exports === 'string' || !isObject(pkg.exports)) return false;
  const key = `./${rel.replace(/^\.\//, '')}`;
  if (key in pkg.exports) return true;
  return Object.keys(pkg.exports).some((pattern) => pattern.includes('*') && new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace('*', '.*')}$`).test(key));
}

/** Rows inserted by a cordis bundle patch file (`- insert: [ {id, name, ...} ]`). */
export function patchRows(document) {
  if (!Array.isArray(document)) return [];
  return document.flatMap((entry) => (isObject(entry) && Array.isArray(entry.insert) ? entry.insert.filter(isObject) : []));
}

function packedSize(pluginDir) {
  const result = spawnSync('npm pack --dry-run --json --ignore-scripts', {
    cwd: pluginDir,
    encoding: 'utf8',
    shell: true,
    windowsHide: true,
    timeout: 120_000,
  });
  if (result.status !== 0) return { error: (result.stderr || result.stdout || 'npm pack failed').trim().slice(0, 500) };
  try {
    const [info] = JSON.parse(result.stdout);
    return { bytes: info.size, unpackedBytes: info.unpackedSize, files: info.files.map((f) => f.path) };
  } catch (error) {
    return { error: `cannot parse npm pack output: ${error.message}` };
  }
}

/**
 * Static facts about a plugin folder. Never imports or runs the plugin's code
 * (`npm pack` runs with --ignore-scripts).
 */
export function collectStaticFacts(pluginDir) {
  const facts = { pluginDir };
  const manifestFile = path.join(pluginDir, 'package.json');
  if (!fs.existsSync(manifestFile)) return { ...facts, error: `no package.json in ${pluginDir}` };
  let pkg;
  try {
    pkg = readJson(manifestFile);
  } catch (error) {
    return { ...facts, error: `package.json is not valid JSON: ${error.message}` };
  }
  facts.pkg = {
    name: pkg.name ?? null,
    version: pkg.version ?? null,
    type: pkg.type ?? null,
    engines: pkg.engines ?? null,
    dependencies: pkg.dependencies ?? {},
    peerDependencies: pkg.peerDependencies ?? {},
    files: pkg.files ?? null,
    hasExports: pkg.exports !== undefined,
    scripts: pkg.scripts ?? {},
    license: pkg.license ?? null,
  };
  facts.entryFile = resolveEntry(pluginDir, pkg);
  facts.entryExists = fs.existsSync(facts.entryFile);

  const patchRel = pkg.dsh?.bundle?.patch;
  facts.patch = { declared: typeof patchRel === 'string' ? patchRel : null };
  if (typeof patchRel === 'string') {
    const patchFile = path.resolve(pluginDir, patchRel);
    facts.patch.file = patchFile;
    facts.patch.exists = fs.existsSync(patchFile);
    facts.patch.exported = exportsAllows(pkg, patchRel);
    if (facts.patch.exists) {
      try {
        facts.patch.rows = patchRows(YAML.parse(fs.readFileSync(patchFile, 'utf8'))).map((r) => ({
          id: r.id ?? null,
          name: r.name ?? null,
          inject: r.inject ?? null,
          config: isObject(r.config) ? r.config : {},
        }));
      } catch (error) {
        facts.patch.parseError = error.message;
      }
    }
  }

  const list = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir) : []);
  const top = list(pluginDir);
  const findTop = (re) => top.find((f) => re.test(f)) ?? null;
  facts.docs = {
    readme: findTop(/^readme(\.md|\.markdown|\.txt)?$/i),
    license: findTop(/^(license|licence|copying)(\.md|\.txt)?$/i),
    changelog: findTop(/^(changelog|changes|history)(\.md|\.txt)?$/i),
  };
  facts.readmeText = facts.docs.readme ? fs.readFileSync(path.join(pluginDir, facts.docs.readme), 'utf8') : null;
  facts.testFiles = ['test', 'tests', '__tests__', 'spec']
    .flatMap((d) => list(path.join(pluginDir, d)).map((f) => `${d}/${f}`))
    .filter((f) => /\.(m?js|cjs|ts|mts)$/.test(f));
  facts.pack = packedSize(pluginDir);
  return facts;
}
