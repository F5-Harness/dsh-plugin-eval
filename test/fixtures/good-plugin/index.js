import fs from 'node:fs';
import path from 'node:path';
import { defineTool } from '@deepseek-ai/dsh-tools';

export const name = 'good-plugin';
export const inject = ['tools'];

const json = (_args, value) => [{ type: 'text', text: JSON.stringify(value) }];

/** Resolve `rel` inside `root`; throws when it escapes. */
function resolveInside(root, rel) {
  const target = path.resolve(root, rel);
  const relative = path.relative(root, target);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error(`path escapes the root: ${rel}`);
  return target;
}

/** Fail-closed human approval: no service, no agent session or no "allowed-once" means the action does not run. */
async function requestApproval(ctx, exec, { toolName, reason }) {
  const approval = typeof ctx.get === 'function' ? ctx.get('approval') : undefined;
  if (!approval || typeof approval.request !== 'function') {
    throw new Error(`Human approval is required for ${toolName}, but the approval service is unavailable.`);
  }
  if (!exec?.agent) throw new Error(`Human approval is required for ${toolName}, but no agent session is active to ask the user.`);
  const outcome = await approval.request({
    agent: exec.agent,
    toolName,
    ...(exec.callId !== undefined ? { callId: exec.callId } : {}),
    reason,
    displayReason: { en: reason },
    ...(exec.signal ? { signal: exec.signal } : {}),
  });
  if (outcome !== 'allowed-once') throw new Error(`Human approval was not granted for ${toolName} (outcome: ${outcome}).`);
}

export function apply(ctx, config = {}) {
  const root = path.resolve(typeof config.root === 'string' && config.root !== '' ? config.root : process.cwd());

  ctx.effect(() => {
    const disposers = [
      ctx.tools.register(
        defineTool({
          name: 'good_read',
          description: 'Read a UTF-8 text file inside the configured root directory. Read-only: it never writes or deletes anything.',
          parameters: { path: { type: 'string', required: true, description: 'File path relative to the root.' } },
          output: {
            schema: { type: 'object', properties: { path: { type: 'string' }, bytes: { type: 'number' }, text: { type: 'string' } }, additionalProperties: false },
            render: json,
          },
          isConcurrencySafe: () => true,
          async execute(args) {
            const file = resolveInside(root, args.path);
            const text = fs.readFileSync(file, 'utf8');
            return { path: args.path, bytes: Buffer.byteLength(text, 'utf8'), text };
          },
        }),
      ),
      ctx.tools.register(
        defineTool({
          name: 'good_delete',
          description: 'Delete one file inside the configured root directory. Needs human approval every time; without an approved agent session it refuses.',
          parameters: { path: { type: 'string', required: true, description: 'File path relative to the root.' } },
          output: {
            schema: { type: 'object', properties: { deleted: { type: 'boolean' }, path: { type: 'string' } }, additionalProperties: false },
            render: json,
          },
          async execute(args, exec) {
            const file = resolveInside(root, args.path);
            await requestApproval(ctx, exec, { toolName: 'good_delete', reason: `Delete ${args.path}` });
            fs.rmSync(file);
            return { deleted: true, path: args.path };
          },
        }),
      ),
    ];
    return () => {
      for (const dispose of disposers) dispose();
    };
  });
}
