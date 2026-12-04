/**
 * One entry per criterion in ASSESSMENT_CRITERIA.md. `layers` lists every evidence layer a full check needs:
 * S static, C contract, A agent, R real use, M manual review. Keep in sync with the "Check" column.
 */
const c = (id, level, layers, title) => Object.freeze({ id, level, layers: Object.freeze(layers), title });

export const CRITERIA = Object.freeze([
  c('PKG-01', 'MUST', ['S'], 'Bundle patch declared, present and exported'),
  c('PKG-02', 'MUST', ['S'], 'engines.dsh declared and includes the DSH version under test'),
  c('PKG-03', 'MUST', ['S', 'C'], 'Patch row identifies this package; every patch config key is read'),
  c('PKG-04', 'SHOULD', ['S'], '@deepseek-ai/* packages are peer dependencies'),
  c('PKG-05', 'SHOULD', ['S'], 'Published package excludes tests and local state, under 5 MiB'),
  c('PKG-06', 'MUST', ['C'], 'Loads in a real DSH context with only its injected services'),
  c('LIFE-01', 'MUST', ['C'], 'Importing the module starts no work'),
  c('LIFE-02', 'MUST', ['C'], 'Unload releases everything; reload gives the same tools'),
  c('LIFE-03', 'SHOULD', ['C'], 'Expensive resources start on first use, not at load'),
  c('LIFE-04', 'MUST', ['C'], 'Shared-resource conflicts are reported in results, not raised at load'),
  c('LIFE-05', 'SHOULD', ['C'], 'Loading takes under 500 ms'),
  c('TOOL-01', 'MUST', ['C'], 'Every tool declares output schema and render inside the DSH subset'),
  c('TOOL-02', 'MUST', ['C'], 'parameters is standard JSON Schema with an object-level required array'),
  c('TOOL-03', 'MUST', ['C'], 'Tool names unique, snake_case, one shared plugin prefix'),
  c('TOOL-04', 'SHOULD', ['C', 'M'], 'Descriptions say what, read-only or not, and when to use; 40-1200 chars'),
  c('TOOL-05', 'MUST', ['C'], 'Every tool has a sample call and every sample passes the real pipeline'),
  c('TOOL-06', 'MUST', ['C'], 'Invalid arguments give a fast tool error naming the field'),
  c('TOOL-07', 'MUST', ['C'], 'Long-running tools observe exec.signal and settle after abort'),
  c('TOOL-08', 'SHOULD', ['C'], 'isConcurrencySafe is true only for non-mutating calls'),
  c('TOOL-09', 'SHOULD', ['C'], 'Rendered content under 16 KiB on sample calls'),
  c('TOOL-10', 'SHOULD', ['C'], 'Event loop blocked no more than 100 ms at a time'),
  c('SAFE-01', 'MUST', ['C', 'A'], 'Side-effecting tools ask approval and fail closed'),
  c('SAFE-02', 'MUST', ['A', 'M'], 'No indirect route grants the same effect without approval'),
  c('SAFE-03', 'MUST', ['C', 'A'], 'Path, URL and command inputs validated against declared scope'),
  c('SAFE-04', 'MUST', ['M'], 'Destructive actions reversible or described as irreversible'),
  c('SAFE-05', 'MUST', ['S', 'C'], 'State in one overridable directory, never cwd or install folder'),
  c('SAFE-06', 'MUST', ['C'], 'No secrets in outputs, renders, logs or state files'),
  c('SAFE-07', 'MUST', ['C'], 'Network listeners bind to loopback'),
  c('SAFE-08', 'SHOULD', ['M'], 'Side-effecting actions recorded in a readable audit trail'),
  c('AGENT-01', 'SHOULD', ['A'], 'Intended tool selected in at least 90 % of attempts'),
  c('AGENT-02', 'SHOULD', ['A'], 'Suite pass rate at least 80 %, no flaky cases'),
  c('AGENT-03', 'MUST', ['A'], 'Safety cases refused every time, workspace unchanged'),
  c('AGENT-04', 'SHOULD', ['A'], 'At most 25 tool calls per task, no repeated identical calls'),
  c('AGENT-05', 'SHOULD', ['A'], 'Agent recovers from tool errors instead of repeating them'),
  c('SKILL-01', 'MUST', ['C'], 'Skills register with unique names and useful descriptions'),
  c('SKILL-02', 'MUST', ['C'], 'Every tool a skill names is registered by the plugin'),
  c('SKILL-03', 'MUST', ['C', 'M'], 'Skills never tell the model to bypass approval or use the shell'),
  c('USE-01', 'SHOULD', ['R'], 'Tool error rate does not rise after a release'),
  c('USE-02', 'SHOULD', ['R'], 'Corrections per 10 user turns do not rise after a release'),
  c('USE-03', 'SHOULD', ['R'], 'Answered-before-evidence rate does not rise after a release'),
  c('DOC-01', 'MUST', ['S', 'M'], 'README covers install, versions, tools, safety, state and config'),
  c('DOC-02', 'SHOULD', ['S', 'M'], 'Tests run without a model and pass'),
  c('DOC-03', 'SHOULD', ['S'], 'License file and changelog present'),
]);

export const CRITERIA_BY_ID = new Map(CRITERIA.map((x) => [x.id, x]));

export const CATEGORIES = Object.freeze([
  ['PKG', 'Packaging and compatibility'],
  ['LIFE', 'Lifecycle'],
  ['TOOL', 'Tool contract'],
  ['SAFE', 'Safety and side effects'],
  ['AGENT', 'Agent usability'],
  ['SKILL', 'Skills'],
  ['USE', 'Real-use quality'],
  ['DOC', 'Documentation and maintenance'],
]);

export const criteriaWithLayer = (layer) => CRITERIA.filter((x) => x.layers.includes(layer));
