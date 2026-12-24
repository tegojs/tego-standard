import { createMockServer, type MockServer } from '@tachybase/test';

import { describe, expect, it, vi } from 'vitest';

import { uiSchemaActions } from '../actions/ui-schema-action';
import { resolveAssociationDisplayDefaults, sanitizeAssociationDefaults } from '../utils/sanitize-association-defaults';

describe('sanitizeAssociationDefaults', () => {
  it('preserves runtime variable defaults in display widgets without querying them as record identities', async () => {
    const projects = { name: 'projects', getField: () => undefined };
    const db = {
      getCollection: (name: string) =>
        name === 'records' ? { getField: () => ({ target: 'projects', targetKey: 'code' }) } : projects,
    };
    const schema = {
      'x-collection-field': 'records.project',
      'x-component-props': { mode: 'Picker', defaultValue: ['{{$user.project}}'] },
      default: '{{$user.project}}',
    };
    const defaults: Parameters<typeof resolveAssociationDisplayDefaults>[0] = [];
    const result = sanitizeAssociationDefaults(schema, db, undefined, 'main', (item) => defaults.push(item));
    const read = vi.fn().mockResolvedValue(undefined);

    await resolveAssociationDisplayDefaults(defaults, read);

    expect(result).toEqual(schema);
    expect(read).not.toHaveBeenCalled();
  });

  it('hydrates composed Picker defaults through authorized reads and removes denied defaults', async () => {
    const projects = { name: 'projects', getField: () => undefined };
    const db = {
      getCollection: (name: string) =>
        name === 'records' ? { getField: () => ({ target: 'projects', targetKey: 'code' }) } : projects,
    };
    const schema = {
      'x-collection-field': 'records.project',
      'x-component-props': { mode: 'Picker' },
      allOf: [{ default: { code: 'allowed', name: 'stale' } }, { default: { code: 'denied', name: 'private' } }],
    };
    const defaults: Parameters<typeof resolveAssociationDisplayDefaults>[0] = [];
    const result = sanitizeAssociationDefaults(schema, db, undefined, 'main', (item) => defaults.push(item));
    const read = vi.fn(async (_source, _collection, _key, value) =>
      value === 'allowed' ? { code: value, name: 'fresh authorized' } : undefined,
    );

    await resolveAssociationDisplayDefaults(defaults, read);

    expect(result.allOf[0].default).toEqual({ code: 'allowed', name: 'fresh authorized' });
    expect(result.allOf[1]).not.toHaveProperty('default');
    expect(read).toHaveBeenCalledWith('main', 'projects', 'code', 'allowed');
    expect(read).toHaveBeenCalledWith('main', 'projects', 'code', 'denied');
    expect(schema.allOf[0].default.name).toBe('stale');
  });

  it('resolves nested association paths, preserves object contracts and never substitutes id for a custom target key', () => {
    const projects = {
      getField: (name: string) => (name === 'owner' ? { target: 'users', targetKey: 'code' } : undefined),
    };
    const db = {
      getCollection: (name: string) =>
        name === 'records' ? { getField: () => ({ target: 'projects' }) } : name === 'projects' ? projects : undefined,
    };
    const result = sanitizeAssociationDefaults(
      {
        properties: {
          owner: { 'x-collection-field': 'records.project.owner', default: { code: 'u1', name: 'secret', id: 9 } },
          missingKey: { 'x-collection-field': 'records.project.owner', default: { id: 9, name: 'secret' } },
          multi: {
            'x-collection-field': 'records.project.owner',
            default: [{ code: 0, name: 'zero' }, null, { name: 'secret' }],
          },
        },
      },
      db,
    );
    expect(result.properties.owner.default).toEqual({ code: 'u1' });
    expect(result.properties.missingKey).not.toHaveProperty('default');
    expect(result.properties.multi.default).toEqual([{ code: 0 }, null]);
  });

  it('uses inherited data-source metadata and sanitizes composition branches without touching ordinary JSON', () => {
    const main = { getCollection: () => ({ getField: () => undefined }) };
    const remote = { getCollection: () => ({ getField: () => ({ target: 'projects', targetKey: 'slug' }) }) };
    const result = sanitizeAssociationDefaults(
      {
        'x-decorator-props': { dataSource: 'external' },
        properties: {
          project: {
            'x-collection-field': 'records.project',
            allOf: [{ default: { slug: 'project-a', name: 'secret' } }],
          },
          payload: {
            'x-decorator-props': { dataSource: 'main' },
            'x-collection-field': 'records.payload',
            default: { untouched: true },
          },
        },
      },
      main,
      (key) => (key === 'external' ? remote : main),
    );
    expect(result.properties.project.allOf[0].default).toEqual({ slug: 'project-a' });
    expect(result.properties.payload.default).toEqual({ untouched: true });
  });
  it('keeps only target identities in association defaults without mutating the cached schema', () => {
    const schema = {
      properties: {
        project: {
          'x-component': 'CollectionField',
          'x-collection-field': 'records.bill_project',
          default: { id: 350, name: 'private project', tenantId: 'tenant-b' },
          'x-component-props': {
            defaultValue: [
              { id: 351, name: 'another private project', tenantId: 'tenant-b' },
              { id: 352, name: 'visible project', tenantId: 'tenant-a' },
            ],
          },
        },
        payload: {
          'x-component': 'CollectionField',
          'x-collection-field': 'records.payload',
          default: { title: 'regular JSON default' },
        },
      },
    };
    const db = {
      getCollection: vi.fn((name: string) => {
        if (name === 'records') {
          return {
            getField: (fieldName: string) =>
              fieldName === 'bill_project' ? { target: 'projects', targetKey: 'id' } : undefined,
          };
        }
        return undefined;
      }),
    };

    const result = sanitizeAssociationDefaults(schema, db);

    expect(result.properties.project.default).toEqual({ id: 350 });
    expect(result.properties.project['x-component-props'].defaultValue).toEqual([{ id: 351 }, { id: 352 }]);
    expect(result.properties.payload.default).toEqual({ title: 'regular JSON default' });
    expect(schema.properties.project.default).toEqual({ id: 350, name: 'private project', tenantId: 'tenant-b' });
  });

  it('drops object defaults that do not contain a target identity', () => {
    const schema = {
      'x-component': 'CollectionField',
      'x-collection-field': 'records.bill_project',
      default: { name: 'private project', tenantId: 'tenant-b' },
    };
    const db = {
      getCollection: () => ({ getField: () => ({ target: 'projects', targetKey: 'id' }) }),
    };

    expect(sanitizeAssociationDefaults(schema, db)).not.toHaveProperty('default');
  });

  it('preserves scalar mode through composition and leaves JSON payloads and variable defaults unchanged', () => {
    const db = {
      getCollection: () => ({
        getField: (name) => (name === 'project' ? { target: 'projects', targetKey: 'code' } : undefined),
      }),
    };
    const schema = {
      properties: {
        project: {
          'x-collection-field': 'records.project',
          'x-component-props': { objectValue: false },
          allOf: [{ default: { code: 'p1', label: 'private' } }],
        },
        scalar: { 'x-collection-field': 'records.project', default: 0 },
        variable: { 'x-collection-field': 'records.project', default: '{{$user.project}}' },
        json: {
          'x-collection-field': 'records.payload',
          default: {
            properties: {
              fake: {
                'x-collection-field': 'records.project',
                default: { code: 'json-data', name: 'intentional JSON' },
              },
            },
          },
        },
      },
    };
    const result = sanitizeAssociationDefaults(schema, db);
    expect(result.properties.project.allOf[0].default).toBe('p1');
    expect(result.properties.scalar.default).toBe(0);
    expect(result.properties.variable.default).toBe('{{$user.project}}');
    expect(result.properties.json.default).toEqual(schema.properties.json.default);
  });

  it('keeps inline creation defaults while sanitizing nested references to existing records', () => {
    const manager = {
      getCollection: (name: string) => ({
        getField: (field: string) =>
          name === 'records' && field === 'lines'
            ? { target: 'lines', targetKey: 'id' }
            : name === 'lines' && field === 'project'
              ? { target: 'projects', targetKey: 'code' }
              : undefined,
      }),
    };
    const schema = {
      'x-component': 'AssociationField',
      'x-collection-field': 'records.lines',
      'x-component-props': { mode: 'SubTable' },
      default: [
        { quantity: 2, project: { code: 'p1', label: 'private' } },
        { id: 12, quantity: 99, project: { code: 'p2', label: 'private' } },
      ],
    };
    expect(sanitizeAssociationDefaults(schema, manager).default).toEqual([
      { quantity: 2, project: { code: 'p1' } },
      { id: 12 },
    ]);
  });

  it.each(['getProperties', 'getJsonSchema'] as const)('%s sanitizes the schema response', async (actionName) => {
    const storedSchema = {
      properties: {
        project: {
          'x-collection-field': 'records.bill_project',
          default: { id: 350, name: 'private project', tenantId: 'tenant-b' },
        },
      },
    };
    const repository = {
      setCache: vi.fn(),
      [actionName]: vi.fn().mockResolvedValue(storedSchema),
    };
    const db = {
      getCollection: (name: string) => {
        if (name === 'uiSchemas') return { repository };
        if (name === 'records') return { getField: () => ({ target: 'projects', targetKey: 'id' }) };
        return undefined;
      },
    };
    const ctx: any = {
      action: { params: { resourceIndex: 'root' } },
      body: undefined,
      cache: {},
      db,
    };

    await uiSchemaActions[actionName](ctx, vi.fn());

    expect(ctx.body.properties.project.default).toEqual({ id: 350 });
    expect(storedSchema.properties.project.default).toEqual({
      id: 350,
      name: 'private project',
      tenantId: 'tenant-b',
    });
  });
});

describe('association defaults over stored schema HTTP actions', () => {
  let app: MockServer;
  beforeAll(async () => {
    app = await createMockServer({ registerActions: true, plugins: ['ui-schema-storage'] });
    app.db.collection({
      name: 'defaultProjects',
      fields: [
        { name: 'code', type: 'string', unique: true },
        { name: 'name', type: 'string' },
      ],
    });
    app.db.collection({
      name: 'defaultRecords',
      fields: [{ name: 'bill_project', type: 'belongsTo', target: 'defaultProjects', targetKey: 'code' }],
    });
    await app.db.sync();
    await app.db.getRepository('defaultProjects').create({ values: { code: 'p1', name: 'fresh authorized project' } });
    app.resourcer.use(async (ctx, next) => {
      if (
        ctx.action.resourceName === 'defaultProjects' &&
        (ctx.get('x-default-test-denied') === 'yes' || ctx.get('x-data-source') === 'pickerExternal')
      )
        ctx.throw(403);
      await next();
    });
  });
  afterAll(async () => app?.destroy());

  it.each(['getJsonSchema', 'getProperties'] as const)(
    '%s sanitizes stored and cached defaults without rewriting them',
    async (action) => {
      const uid = `association-default-${action}`;
      const schema = {
        'x-uid': uid,
        type: 'object',
        properties: {
          project: {
            'x-uid': `${uid}-field`,
            'x-collection-field': 'defaultRecords.bill_project',
            default: { code: 'p1', id: 350, name: 'private label', tenantId: 'other' },
          },
        },
      };
      await app.db.getRepository('uiSchemas').insert(schema);
      for (let index = 0; index < 2; index++) {
        const response = await app.agent().resource('uiSchemas')[action]({ resourceIndex: uid });
        expect(response.status).toBe(200);
        expect(response.body.data.properties.project.default).toEqual({ code: 'p1' });
      }
      const stored = await app.db.getRepository('uiSchemas').getJsonSchema(uid);
      expect(stored.properties.project.default).toEqual(schema.properties.project.default);
    },
  );

  it.each(['getJsonSchema', 'getProperties'] as const)(
    '%s retains the source of an asynchronously loaded subtree',
    async (action) => {
      const uid = `external-default-${action}`;
      const manager = { getCollection: () => ({ getField: () => ({ target: 'projects', targetKey: 'slug' }) }) };
      app.dataSourceManager.dataSources.set('defaultsExternal', { collectionManager: manager } as any);
      await app.db.getRepository('uiSchemas').insert({
        'x-uid': uid,
        'x-decorator-props': { dataSource: 'defaultsExternal' },
        properties: {
          async: {
            'x-uid': `${uid}-async`,
            'x-async': true,
            properties: {
              project: {
                'x-collection-field': 'defaultRecords.bill_project',
                default: { slug: 'remote-p1', code: 'wrong-main-key', name: 'external private' },
              },
            },
          },
        },
      });
      const response = await app
        .agent()
        .resource('uiSchemas')
        [action]({ resourceIndex: `${uid}-async` });
      expect(response.status).toBe(200);
      expect(response.body.data.properties.project.default).toEqual({ slug: 'remote-p1' });
      app.dataSourceManager.dataSources.delete('defaultsExternal');
    },
  );

  it('hydrates Picker defaults using the current resource authorization instead of a stale stored record', async () => {
    await app.db.getRepository('uiSchemas').insert({
      'x-uid': 'picker-default',
      properties: {
        project: {
          'x-collection-field': 'defaultRecords.bill_project',
          'x-component-props': { mode: 'Picker' },
          default: { code: 'p1', name: 'stale private label' },
        },
      },
    });
    const allowed = await app.agent().resource('uiSchemas').getJsonSchema({ resourceIndex: 'picker-default' });
    expect(allowed.status).toBe(200);
    expect(allowed.body.data.properties.project.default).toMatchObject({
      code: 'p1',
      name: 'fresh authorized project',
    });
    const denied = await app
      .agent()
      .set('x-default-test-denied', 'yes')
      .resource('uiSchemas')
      .getJsonSchema({ resourceIndex: 'picker-default' });
    expect(denied.status).toBe(200);
    expect(denied.body.data.properties.project).not.toHaveProperty('default');
    expect(JSON.stringify(denied.body)).not.toContain('fresh authorized project');
    expect(JSON.stringify(denied.body)).not.toContain('stale private label');
  });

  it('hydrates scalar Picker defaults into records only when the target read is authorized', async () => {
    await app.db.getRepository('uiSchemas').insert({
      'x-uid': 'picker-scalar-default',
      properties: {
        project: {
          'x-collection-field': 'defaultRecords.bill_project',
          'x-component-props': { mode: 'Picker' },
          default: 'p1',
        },
      },
    });
    const allowed = await app.agent().resource('uiSchemas').getJsonSchema({ resourceIndex: 'picker-scalar-default' });
    expect(allowed.status).toBe(200);
    expect(allowed.body.data.properties.project.default).toMatchObject({
      code: 'p1',
      name: 'fresh authorized project',
    });

    const denied = await app
      .agent()
      .set('x-default-test-denied', 'yes')
      .resource('uiSchemas')
      .getJsonSchema({ resourceIndex: 'picker-scalar-default' });
    expect(denied.status).toBe(200);
    expect(denied.body.data.properties.project).not.toHaveProperty('default');
    expect(JSON.stringify(denied.body)).not.toContain('fresh authorized project');
  });

  it('fails closed for an external Picker when its own dispatcher denies a same-key main record', async () => {
    const main = app.mainDataSource;
    app.dataSourceManager.dataSources.set('pickerExternal', {
      name: 'pickerExternal',
      resourceManager: main.resourceManager,
      collectionManager: main.collectionManager,
      middleware: (middlewares: any) => main.middleware(middlewares),
    } as any);
    await app.db.getRepository('uiSchemas').insert({
      'x-uid': 'external-picker-default',
      'x-decorator-props': { dataSource: 'pickerExternal' },
      properties: {
        project: {
          'x-collection-field': 'defaultRecords.bill_project',
          'x-component-props': { mode: 'Picker' },
          default: { code: 'p1', name: 'external stale' },
        },
      },
    });
    const response = await app
      .agent()
      .resource('uiSchemas')
      .getJsonSchema({ resourceIndex: 'external-picker-default' });
    expect(response.status).toBe(200);
    expect(response.body.data.properties.project).not.toHaveProperty('default');
    expect(JSON.stringify(response.body)).not.toContain('external stale');
    expect(JSON.stringify(response.body)).not.toContain('fresh authorized project');
    app.dataSourceManager.dataSources.delete('pickerExternal');
  });
});
