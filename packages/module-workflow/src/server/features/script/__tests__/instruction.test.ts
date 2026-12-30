import { describe, expect, it, vi } from 'vitest';

import { JOB_STATUS } from '../../../constants';
import { ScriptInstruction } from '../script.instruction';

describe('ScriptInstruction', () => {
  it('runs a legacy node without a sourceArray', async () => {
    const instruction = new ScriptInstruction({} as any);
    const result = await instruction.run(
      {
        id: 1,
        config: {
          type: 'js',
          code: 'ctx.body = { ok: true };',
        },
      } as any,
      undefined,
      {} as any,
    );

    expect(result).toEqual({
      result: { ok: true },
      status: JOB_STATUS.RESOLVED,
    });
  });

  it('uses empty arrays for null data sources while preserving values', async () => {
    const instruction = new ScriptInstruction({} as any);
    const processor = {
      getParsedValue: vi.fn((sourcePath: string) => (sourcePath === 'empty' ? null : [{ id: 1 }])),
    } as any;
    const result = await instruction.run(
      {
        id: 1,
        config: {
          sourceArray: [
            { keyName: 'emptyItems', sourcePath: 'empty' },
            { keyName: 'items', sourcePath: 'items' },
          ],
          type: 'js',
          code: `const { emptyItems, items } = ctx.data;
ctx.body = [emptyItems, items].filter((item) => item.length > 0);`,
        },
      } as any,
      undefined,
      processor,
    );

    expect(result).toEqual({
      result: [[{ id: 1 }]],
      status: JOB_STATUS.RESOLVED,
    });
    expect(processor.getParsedValue).toHaveBeenNthCalledWith(1, 'empty', 1);
    expect(processor.getParsedValue).toHaveBeenNthCalledWith(2, 'items', 1);
  });

  it('passes the original request and database event options to TypeScript scripts', async () => {
    const instruction = new ScriptInstruction({ name: 'workflow' } as any);
    const httpContext = Object.assign(Object.create({ get: () => 'test-request' }), {
      action: { resourceName: 'roles', actionName: 'check', params: {} },
      body: { allowMenuItemIds: ['public', 'internal'] },
    });
    const options = {
      plugin: instruction.workflow,
      httpContext,
      context: { source: 'event' },
      transaction: { id: 'transaction' },
      dbModel: { id: 42 },
      dbOptions: { values: { label: 'changed' } },
      customOption: 'extension',
      app: { extension: 'app-extension' },
    };
    const result = await instruction.run(
      {
        id: 1,
        config: {
          type: 'ts',
          code: `export default async (_data, options) => {
            const { httpContext: ctx, context, transaction, dbModel, dbOptions, customOption } = options;
            ctx.body.allowMenuItemIds = ctx.body.allowMenuItemIds.filter(id => id !== 'internal');
            options.customOption = 'updated';
            return [ctx.action.resourceName, ctx.get('X-Request-Id'), context.source,
              transaction.id, dbModel.id, dbOptions.values.label, customOption,
              options.plugin.name, options.app.extension];
          }`,
        },
      } as any,
      undefined,
      { options } as any,
    );

    expect(result).toEqual({
      result: [
        'roles',
        'test-request',
        'event',
        'transaction',
        42,
        'changed',
        'extension',
        'workflow',
        'app-extension',
      ],
      status: JOB_STATUS.RESOLVED,
    });
    expect(httpContext.body.allowMenuItemIds).toEqual(['public']);
    expect(options.customOption).toBe('extension');
  });

  it('keeps explicitly registered legacy modules available to TypeScript imports', async () => {
    const instruction = new ScriptInstruction({
      app: { modules: { '@tachybase/database': { marker: 'registered' } } },
    } as any);
    const result = await instruction.run(
      {
        id: 1,
        config: {
          type: 'ts',
          code: `import { marker } from '@tachybase/database';
            export default async () => marker;`,
        },
      } as any,
      undefined,
      { options: { plugin: instruction.workflow } } as any,
    );

    expect(result).toEqual({ status: JOB_STATUS.RESOLVED, result: 'registered' });
  });

  it('preserves undefined sources so scripts can distinguish missing paths', async () => {
    const instruction = new ScriptInstruction({} as any);
    const processor = {
      getParsedValue: vi.fn((sourcePath: string) => (sourcePath === 'missing' ? undefined : { id: 1 })),
    } as any;
    const result = await instruction.run(
      {
        id: 1,
        config: {
          sourceArray: [
            { keyName: 'missing', sourcePath: 'missing' },
            { keyName: 'fallback', sourcePath: 'fallback' },
          ],
          type: 'js',
          code: 'ctx.body = ctx.data.missing ? ctx.data.missing : ctx.data.fallback;',
        },
      } as any,
      undefined,
      processor,
    );

    expect(result).toEqual({
      result: { id: 1 },
      status: JOB_STATUS.RESOLVED,
    });
  });
});
