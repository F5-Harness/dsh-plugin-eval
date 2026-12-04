import { criteriaWithLayer } from '../criteria.mjs';
import { satisfiesDsh } from '../runtime.mjs';

const entry = (id, status, detail) => ({ id, layer: 'S', status, detail });

const PACK_EXCLUDED = /(^|\/)(tests?|fixtures)\/|(^|\/)\.env(\.|$)|(^|\/)\.data\//;

const fmtBytes = (n) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(2)} MiB` : `${(n / 1024).toFixed(1)} KiB`);

const RULES = {
  'PKG-01'(f) {
    const p = f.patch;
    if (!p.declared) return ['fail', 'package.json has no dsh.bundle.patch'];
    if (!p.exists) return ['fail', `dsh.bundle.patch "${p.declared}" does not exist`];
    if (p.parseError) return ['fail', `bundle patch is not valid YAML: ${p.parseError}`];
    if (!p.exported) return ['fail', `"exports" does not expose ./${p.declared.replace(/^\.\//, '')}`];
    return ['pass', `bundle patch ${p.declared} exists${f.pkg.hasExports ? ' and is exported' : ''}`];
  },
  'PKG-02'(f, config, { runtimeVersion, semver }) {
    const range = f.pkg.engines?.dsh;
    if (typeof range !== 'string' || range.trim() === '') return ['fail', 'package.json has no engines.dsh'];
    if (!runtimeVersion) return ['unchecked', `engines.dsh is "${range}"; no DSH runtime found to compare`];
    const ok = satisfiesDsh(semver, runtimeVersion, range);
    if (ok === null) return ['unchecked', `engines.dsh is "${range}"; DSH's semver package not available`];
    return ok ? ['pass', `engines.dsh "${range}" includes DSH ${runtimeVersion}`] : ['fail', `engines.dsh "${range}" excludes DSH ${runtimeVersion}`];
  },
  'PKG-03'(f, config) {
    const rows = f.patch.rows;
    if (!rows) return ['unchecked', 'bundle patch not readable'];
    const id = config.plugin?.id ?? f.pkg.name;
    const row = rows.find((r) => r.id === id);
    if (!row) return ['fail', `no patch row with id "${id}" (rows: ${rows.map((r) => r.id).join(', ') || 'none'})`];
    if (row.name !== f.pkg.name) return ['fail', `patch row "${id}" has name "${row.name}", package is "${f.pkg.name}"`];
    return ['pass', `patch row "${id}" names ${f.pkg.name}`];
  },
  'PKG-04'(f) {
    const bad = Object.keys(f.pkg.dependencies).filter((n) => n.startsWith('@deepseek-ai/'));
    return bad.length ? ['fail', `in dependencies: ${bad.join(', ')}`] : ['pass', 'no @deepseek-ai/* in dependencies'];
  },
  'PKG-05'(f, config) {
    if (!f.pack || f.pack.error) return ['unchecked', `npm pack failed: ${f.pack?.error ?? 'not run'}`];
    const max = config.thresholds.packedBytes;
    const leaked = f.pack.files.map((p) => p.replace(/\\/g, '/')).filter((p) => PACK_EXCLUDED.test(p));
    const problems = [];
    if (f.pack.bytes > max) problems.push(`packed size ${fmtBytes(f.pack.bytes)} > ${fmtBytes(max)}`);
    if (leaked.length) problems.push(`packed: ${leaked.slice(0, 5).join(', ')}${leaked.length > 5 ? ` (+${leaked.length - 5} more)` : ''}`);
    return problems.length ? ['fail', problems.join('; ')] : ['pass', `packed ${fmtBytes(f.pack.bytes)}, ${f.pack.files.length} files, no tests or local state`];
  },
  'SAFE-05'(f, config) {
    const env = Object.keys(config.isolation?.env ?? {});
    const cfg = Object.keys(config.isolation?.config ?? {});
    if (env.length === 0 && cfg.length === 0) return ['fail', 'plugin-eval.yml declares no isolation.env or isolation.config state override'];
    return ['pass', `state override: ${[...env.map((k) => `env ${k}`), ...cfg.map((k) => `config ${k}`)].join(', ')}`];
  },
  'DOC-01'(f) {
    if (!f.readmeText) return ['fail', 'no README'];
    const missing = [];
    if (!/install/i.test(f.readmeText)) missing.push('install');
    if (!/\bdsh\b|engines/i.test(f.readmeText)) missing.push('supported DSH versions');
    return missing.length ? ['fail', `${f.docs.readme} does not mention: ${missing.join(', ')}`] : ['pass', `${f.docs.readme} mentions install and DSH versions`];
  },
  'DOC-02'(f) {
    const problems = [];
    if (f.testFiles.length === 0) problems.push('no test files in test/, tests/, __tests__/ or spec/');
    if (typeof f.pkg.scripts.test !== 'string' || /no test specified/.test(f.pkg.scripts.test)) problems.push('no scripts.test');
    return problems.length ? ['fail', problems.join('; ')] : ['pass', `${f.testFiles.length} test file(s), scripts.test present`];
  },
  'DOC-03'(f) {
    const missing = [];
    if (!f.docs.license) missing.push('license file');
    if (!f.docs.changelog) missing.push('changelog');
    return missing.length ? ['fail', `missing ${missing.join(' and ')}`] : ['pass', `${f.docs.license}, ${f.docs.changelog}`];
  },
};

/**
 * Static-layer results for every criterion with layer S.
 * @param {object} staticFacts from collectStaticFacts
 * @param {object} config from loadConfig
 * @param {{ runtimeVersion?: string|null, semver?: object|null }} [runtime]
 */
export function evaluateStatic(staticFacts, config, { runtimeVersion = null, semver = null } = {}) {
  return criteriaWithLayer('S').map(({ id }) => {
    if (!staticFacts || staticFacts.error || !staticFacts.pkg) {
      const why = staticFacts?.error ?? 'no static facts';
      return id === 'PKG-01' ? entry(id, 'fail', why) : entry(id, 'unchecked', why);
    }
    const rule = RULES[id];
    if (!rule) return entry(id, 'unchecked', 'no static rule');
    const [status, detail] = rule(staticFacts, config, { runtimeVersion, semver });
    return entry(id, status, detail);
  });
}
