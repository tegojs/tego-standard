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

  it('provides the application database to TypeScript scripts', async () => {
    const db = {
      getRepository: vi.fn(() => 'users-repository'),
    };
    const instruction = new ScriptInstruction({ app: { db, modules: {}, logger: { error: vi.fn() } } } as any);
    const result = await instruction.run(
      {
        id: 1,
        config: {
          type: 'ts',
          code: `export default async (_data, options) => options.context.db.getRepository('users');`,
        },
      } as any,
      undefined,
      {
        options: { plugin: instruction.workflow },
      } as any,
    );

    expect(result).toEqual({
      result: 'users-repository',
      status: JOB_STATUS.RESOLVED,
    });
    expect(db.getRepository).toHaveBeenCalledWith('users');
  });
  it('prefers the event database context when processor options omit a database', async () => {
    const eventDb = {
      getRepository: vi.fn(() => 'event-users-repository'),
    };
    const instruction = new ScriptInstruction({} as any);
    const result = await instruction.run(
      {
        id: 1,
        config: {
          type: 'ts',
          code: `export default async (_data, options) => options.db.getRepository('users');`,
        },
      } as any,
      undefined,
      {
        options: { plugin: {}, httpContext: { db: eventDb } },
      } as any,
    );

    expect(result).toEqual({
      result: 'event-users-repository',
      status: JOB_STATUS.RESOLVED,
    });
    expect(eventDb.getRepository).toHaveBeenCalledWith('users');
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

  it('exposes the resolved database through httpContext.tego.db', async () => {
    const tenantDb = {
      getRepository: vi.fn(() => 'tenant-users-repository'),
    };
    const applicationDb = {
      getRepository: vi.fn(() => 'application-users-repository'),
    };
    const instruction = new ScriptInstruction({
      app: { db: applicationDb, modules: {}, logger: { error: vi.fn() } },
    } as any);
    const result = await instruction.run(
      {
        id: 1,
        config: {
          type: 'ts',
          code: `export default async (_data, { httpContext: ctx }) =>
            [ctx.tego.resourceName, ctx.tego.db.getRepository('users')];`,
        },
      } as any,
      undefined,
      {
        options: {
          plugin: instruction.workflow,
          context: { db: tenantDb },
          httpContext: { tego: { db: applicationDb, resourceName: 'roles' } },
        },
      } as any,
    );

    expect(result).toEqual({
      result: ['roles', 'tenant-users-repository'],
      status: JOB_STATUS.RESOLVED,
    });
    expect(tenantDb.getRepository).toHaveBeenCalledWith('users');
    expect(applicationDb.getRepository).not.toHaveBeenCalled();
  });

  it('writes HTTP responses back when the event supplies a different database', async () => {
    const db = {};
    const instruction = new ScriptInstruction({ app: { db, modules: {} } } as any);
    const context = { db, source: 'database-event' };
    const httpContext = Object.assign(
      Object.create({
        getRequestTag() {
          return this.requestTag;
        },
      }),
      {
        tego: Object.assign(
          Object.create({
            getDatabase() {
              return this.db;
            },
          }),
          { db: {} },
        ),
        requestTag: 'request-extension',
        status: 200,
        body: { pending: true },
      },
    );
    const result = await instruction.run(
      {
        id: 1,
        config: {
          type: 'ts',
          code: `export default async (_data, { context, httpContext: ctx }) => {
            ctx.status = 202;
            ctx.body = { accepted: true };
            return [context.source, ctx.getRequestTag(), ctx.tego.getDatabase() === ctx.db];
          }`,
        },
      } as any,
      undefined,
      { options: { plugin: instruction.workflow, context, httpContext } } as any,
    );

    expect(result).toEqual({
      result: ['database-event', 'request-extension', true],
      status: JOB_STATUS.RESOLVED,
    });
    expect(httpContext.status).toBe(202);
    expect(httpContext.body).toEqual({ accepted: true });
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
