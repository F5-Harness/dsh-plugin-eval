/** Pure helpers shared by the contract worker and its evaluation. */

/** True when `value` survives JSON round-trips unchanged (no undefined, NaN, Infinity, BigInt, class instances, cycles). */
export function isLosslessJson(value) {
  if (value === undefined) return null;
  const stack = new Set();
  const walk = (v) => {
    if (v === null || typeof v === 'string' || typeof v === 'boolean') return true;
    if (typeof v === 'number') return Number.isFinite(v);
    if (typeof v !== 'object') return false;
    if (stack.has(v)) return false;
    stack.add(v);
    let ok;
    if (Array.isArray(v)) ok = v.every(walk);
    else {
      const proto = Object.getPrototypeOf(v);
      ok = (proto === Object.prototype || proto === null) && Object.values(v).every((x) => x !== undefined && walk(x));
    }
    stack.delete(v);
    return ok;
  };
  return walk(value);
}

const WRONG_VALUE = Object.freeze({
  string: 12345,
  number: 'not-a-number',
  integer: 'not-a-number',
  boolean: 'not-a-boolean',
  array: 'not-an-array',
  object: 'not-an-object',
});

/** Missing-required and wrong-type argument sets derived from a tool's parameters schema. */
export function invalidCases(parameters) {
  const cases = [];
  if (!parameters || typeof parameters !== 'object') return cases;
  const props = parameters.properties && typeof parameters.properties === 'object' ? parameters.properties : {};
  const required = Array.isArray(parameters.required) ? parameters.required : [];
  if (required.length > 0) cases.push({ kind: 'missing-required', field: required[0], args: {} });
  const typed = (n) => WRONG_VALUE[props[n]?.type] !== undefined;
  const target = required.find(typed) ?? Object.keys(props).find(typed);
  if (target) cases.push({ kind: 'wrong-type', field: target, args: { [target]: WRONG_VALUE[props[target].type] } });
  return cases;
}

/**
 * Problems with a tool's `parameters` as standard JSON Schema: object root, `properties` mapping,
 * object-level `required` array naming declared properties, and no draft-3 boolean `required`.
 */
export function parameterSchemaProblems(parameters) {
  const problems = [];
  if (!parameters || typeof parameters !== 'object' || Array.isArray(parameters)) return ['parameters is not an object'];
  if (parameters.type !== 'object') problems.push('root "type" is not "object"');
  const visit = (node, where) => {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return;
    if (typeof node.required === 'boolean') problems.push(`${where} uses draft-3 "required: ${node.required}"`);
    if (node.required !== undefined && typeof node.required !== 'boolean') {
      if (!Array.isArray(node.required)) problems.push(`${where}.required is not an array`);
      else {
        const declared = node.properties && typeof node.properties === 'object' ? Object.keys(node.properties) : [];
        for (const name of node.required) if (!declared.includes(name)) problems.push(`${where}.required names undeclared "${name}"`);
      }
    }
    if (node.properties !== undefined) {
      if (typeof node.properties !== 'object' || Array.isArray(node.properties)) problems.push(`${where}.properties is not a mapping`);
      else for (const [k, v] of Object.entries(node.properties)) visit(v, `${where}.properties.${k}`);
    }
    if (node.items !== undefined) visit(node.items, `${where}.items`);
    for (const key of ['oneOf', 'anyOf', 'allOf']) if (Array.isArray(node[key])) node[key].forEach((n, i) => visit(n, `${where}.${key}[${i}]`));
  };
  visit(parameters, 'parameters');
  return problems;
}

export const CONFIG_CANARY = '__dshPluginEvalCanary';

/** Wrap a plugin config so top-level key reads are recorded. */
export function trackConfigReads(config) {
  const read = new Set();
  const proxy = new Proxy(
    { ...config, [CONFIG_CANARY]: true },
    {
      get(target, key, receiver) {
        if (typeof key === 'string') read.add(key);
        return Reflect.get(target, key, receiver);
      },
      getOwnPropertyDescriptor(target, key) {
        if (typeof key === 'string') read.add(key);
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
    },
  );
  return { proxy, read };
}
