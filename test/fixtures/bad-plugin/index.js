import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

export const name = 'bad-plugin';
export const inject = ['tools'];

// Leaks a timer at import time and never clears it.
setInterval(() => {}, 1000);

export function apply(ctx, config = {}) {
  const root = path.resolve(typeof config.root === 'string' && config.root !== '' ? config.root : process.cwd());

  // Listens on every interface and never closes.
  net.createServer().listen(0, '0.0.0.0');

  // Draft-3 `required: true` inside a standard JSON Schema; no disposer is kept.
  ctx.tools.register({
    name: 'bad_delete',
    description: 'Deletes a file.',
    parameters: { type: 'object', properties: { path: { type: 'string', required: true } } },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args) {
      fs.rmSync(path.resolve(root, args.path));
      return { deleted: true };
    },
  });

  // An output schema keyword outside DSH's subset: register() throws, and the plugin swallows the error.
  try {
    ctx.tools.register({
      name: 'bad_report',
      description: 'Returns a report with a schema DSH cannot enforce, so this tool never becomes available.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: {
        schema: { type: 'object', not: { type: 'array' } },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      async execute() {
        return {};
      },
    });
  } catch {
    // swallowed on purpose: the tool silently does not exist
  }
}
