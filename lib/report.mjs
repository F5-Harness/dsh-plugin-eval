import { DEFAULT_THRESHOLDS } from './config.mjs';
import { CATEGORIES, CRITERIA } from './criteria.mjs';

const REVIEW_LAYERS = new Set(['M', 'R']);
const LAYER_NAMES = { S: 'static', C: 'contract', A: 'agent', R: 'real use', M: 'manual review' };

/** Combine per-layer statuses: any fail -> fail; all pass/na -> pass (all na -> na); some pass + unchecked -> partial. */
export function combineStatus(input) {
  const statuses = input.flatMap((s) => (s === 'partial' ? ['pass', 'unchecked'] : [s]));
  if (statuses.length === 0) return 'unchecked';
  if (statuses.includes('fail')) return 'fail';
  if (statuses.every((s) => s === 'na')) return 'na';
  if (statuses.every((s) => s === 'pass' || s === 'na')) return 'pass';
  if (statuses.includes('pass')) return 'partial';
  return 'unchecked';
}

function reviewLayer(review, layer) {
  if (!review) return { status: 'unchecked', detail: `${LAYER_NAMES[layer]}: no review recorded in plugin-eval.yml` };
  const note = review.note ? `: ${review.note}` : '';
  return { status: review.result === 'fail' ? 'fail' : 'pass', detail: `${LAYER_NAMES[layer]} by ${review.by}${note}` };
}

/** Verdict per ASSESSMENT_CRITERIA.md. */
export function computeVerdict(criteria, shouldPassRate = DEFAULT_THRESHOLDS.shouldPassRate) {
  const must = criteria.filter((c) => c.level === 'MUST');
  const should = criteria.filter((c) => c.level === 'SHOULD');
  const mustFailed = must.filter((c) => c.status === 'fail').map((c) => c.id);
  const mustOpen = must.filter((c) => c.status === 'partial' || c.status === 'unchecked').map((c) => c.id);
  const checked = should.filter((c) => c.status === 'pass' || c.status === 'fail');
  const passed = checked.filter((c) => c.status === 'pass').length;
  const rate = checked.length ? passed / checked.length : null;
  const reasons = [];
  let verdict;
  if (mustFailed.length) {
    verdict = 'Not ready';
    reasons.push(`MUST criteria failed: ${mustFailed.join(', ')}`);
  } else {
    if (mustOpen.length) reasons.push(`MUST criteria not fully checked: ${mustOpen.join(', ')}`);
    if (rate === null) reasons.push('no SHOULD criterion was fully checked');
    else if (rate < shouldPassRate) reasons.push(`${passed} of ${checked.length} checked SHOULD criteria pass (${Math.round(rate * 100)} % < ${Math.round(shouldPassRate * 100)} %)`);
    verdict = reasons.length ? 'Ready with gaps' : 'Ready';
  }
  return {
    verdict,
    reasons,
    mustFailed,
    mustUnchecked: mustOpen,
    should: { checked: checked.length, passed, rate, threshold: shouldPassRate },
  };
}

/**
 * Merge evaluator entries ({ id, layer, status, detail }) and config.reviews into per-criterion results and a verdict.
 * @param {{ config: object, entries: object[], meta?: object }} input
 */
export function buildReport({ config, entries, meta = {} }) {
  const reviews = config?.reviews ?? {};
  const byKey = new Map();
  for (const e of entries ?? []) {
    const key = `${e.id}/${e.layer}`;
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(e);
  }
  const criteria = CRITERIA.map((c) => {
    const layers = {};
    const details = [];
    for (const layer of c.layers) {
      let status;
      let layerDetails;
      if (REVIEW_LAYERS.has(layer)) {
        const r = reviewLayer(reviews[c.id], layer);
        status = r.status;
        layerDetails = [r.detail];
      } else {
        const found = byKey.get(`${c.id}/${layer}`) ?? [];
        if (found.length === 0) {
          status = 'unchecked';
          layerDetails = [`${LAYER_NAMES[layer]}: not run`];
        } else {
          status = combineStatus(found.map((e) => e.status));
          layerDetails = found.map((e) => `${LAYER_NAMES[layer]}: ${e.detail ?? e.status}`);
        }
      }
      layers[layer] = status;
      details.push(...layerDetails);
    }
    return { id: c.id, level: c.level, title: c.title, status: combineStatus(Object.values(layers)), layers, details };
  });
  const shouldPassRate = config?.thresholds?.shouldPassRate ?? DEFAULT_THRESHOLDS.shouldPassRate;
  const counts = {};
  for (const c of criteria) counts[c.status] = (counts[c.status] ?? 0) + 1;
  return {
    meta,
    verdict: computeVerdict(criteria, shouldPassRate),
    counts,
    thresholds: { ...DEFAULT_THRESHOLDS, ...(config?.thresholds ?? {}) },
    criteria,
  };
}

const STATUS_LABEL = { pass: 'pass', fail: 'FAIL', partial: 'partial', na: 'n/a', unchecked: 'not checked' };
const cell = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');

export function toMarkdown(report) {
  const v = report.verdict;
  const lines = [];
  const title = report.meta?.plugin ? `dsh-plugin-eval: ${report.meta.plugin}` : 'dsh-plugin-eval report';
  lines.push(`# ${title}`, '');
  lines.push(`**Verdict: ${v.verdict}**`, '');
  for (const r of v.reasons) lines.push(`- ${r}`);
  if (v.reasons.length) lines.push('');
  const rate = v.should.rate === null ? 'n/a' : `${Math.round(v.should.rate * 100)} %`;
  lines.push(`MUST failed: ${v.mustFailed.length}, MUST not fully checked: ${v.mustUnchecked.length}, SHOULD pass rate: ${rate} (${v.should.passed}/${v.should.checked}, threshold ${Math.round(v.should.threshold * 100)} %)`, '');
  const metaPairs = Object.entries(report.meta ?? {}).filter(([k, val]) => k !== 'plugin' && (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean'));
  if (metaPairs.length) {
    for (const [k, val] of metaPairs) lines.push(`- ${k}: ${val}`);
    lines.push('');
  }
  lines.push(
    'Status: `pass` every needed layer passed or does not apply; `FAIL` some layer failed; `partial` some layers passed and others are not checked yet;',
    '`n/a` does not apply to this plugin; `not checked` no evidence yet. Layers: S static, C contract, A agent, R real use, M manual review.',
    '',
  );
  for (const [prefix, name] of CATEGORIES) {
    const rows = report.criteria.filter((c) => c.id.startsWith(`${prefix}-`));
    if (rows.length === 0) continue;
    lines.push(`## ${name} (${prefix})`, '', '| ID | Level | Status | Layers | Criterion | Details |', '|---|---|---|---|---|---|');
    for (const c of rows) {
      const layers = Object.entries(c.layers).map(([l, s]) => `${l}: ${STATUS_LABEL[s] ?? s}`).join(', ');
      lines.push(`| ${c.id} | ${c.level} | ${STATUS_LABEL[c.status] ?? c.status} | ${cell(layers)} | ${cell(c.title)} | ${c.details.map(cell).join('<br>')} |`);
    }
    lines.push('');
  }
  lines.push('## Thresholds used', '', ...Object.entries(report.thresholds).map(([k, val]) => `- ${k}: ${val}`), '');
  return lines.join('\n');
}

export function toJson(report) {
  return `${JSON.stringify(report, null, 2)}\n`;
}
