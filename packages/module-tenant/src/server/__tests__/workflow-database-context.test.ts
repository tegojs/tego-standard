import { ResourceEventTrigger } from '../../../../module-event-source/src/server/trigger/ResourceEventTrigger';
import printStyles from '../../../../module-hera/src/server/collections/printStyles';
import WorkflowPlugin, { EXECUTION_STATUS, JOB_STATUS } from '../../../../module-workflow/src/server';
import { waitForWorkflowIdle } from '../../../../module-workflow/src/server/__tests__/utils';
import type { ExecutionModel } from '../../../../module-workflow/src/server/types';
import PluginDepartmentServer from '../../../../plugin-department/src/server/plugin';
import SequenceFieldPlugin from '../../../../plugin-field-sequence/src/server';
import workflowTestTriggers from '../../../../plugin-workflow-test/src/server/triggers';
import { createTenantApp } from './utils';

describe('workflow code database write context', () => {
  let app: Awaited<ReturnType<typeof createTenantApp>>;
  let plugin: WorkflowPlugin;
  let user;
  const name = 'workflowNativeBulkRows';
  const sharedName = 'workflowNativeSharedRows';
  const itemsName = 'workflowScriptChildRows';

  beforeAll(async () => {
    app = await createTenantApp({
      database: { dialect: 'sqlite', storage: ':memory:' },
      extraPlugins: [
        [
          SequenceFieldPlugin,
          { name: 'sequence-field', packageName: '@tachybase/plugin-field-sequence', workspaceSource: true },
        ],
        [
          PluginDepartmentServer,
          { name: 'department', packageName: '@tachybase/plugin-department', workspaceSource: true },
        ],
        [
          WorkflowPlugin,
          {
            name: 'workflow',
            packageName: '@tachybase/module-workflow',
            workspaceSource: true,
            triggers: workflowTestTriggers,
          },
        ],
      ],
    });
    plugin = app.pm.get('workflow') as WorkflowPlugin;
    await app.db.getRepository('tenants').create({ values: [{ id: 'A', name: 'A', enabled: true }] });
    user = await app.db.getRepository('users').create({ values: { username: 'bulk-writer', roles: ['admin'] } });
    for (const [collectionName, tenancy] of [
      [name, 'tenantScoped'],
      [sharedName, 'shared'],
    ]) {
      await app.db.getRepository('collections').create({
        context: {},
        values: {
          name: collectionName,
          tenancy,
          fields: [
            { name: 'label', type: 'string' },
            { name: 'recordKey', type: 'string' },
          ],
        },
      });
    }
    await app.db.getRepository('collections').create({
      context: {},
      values: {
        name: itemsName,
        tenancy: 'tenantScoped',
        fields: [
          { name: 'label', type: 'string' },
          { name: 'parentId', type: 'bigInt' },
        ],
      },
    });
    app.db.getCollection(name).setField('items', { type: 'hasMany', target: itemsName, foreignKey: 'parentId' });
    app.db.collection(printStyles);
    await app.db.sync();
  });
  afterEach(async () => {
    await waitForWorkflowIdle(app);
    await app.db.getCollection(name).model.destroy({ where: {}, hooks: false });
    await app.db.getCollection(sharedName).model.destroy({ where: {}, hooks: false });
    await app.db.getCollection(itemsName).model.destroy({ where: {}, hooks: false });
  });
  afterAll(() => app?.destroy());

  async function execute(
    body: string,
    { sync = true, tenantId = 'A', httpContext = true, directContext = false } = {},
  ) {
    const flow = await app.db
      .getRepository('workflows')
      .create({ values: { enabled: true, type: sync ? 'syncTrigger' : 'asyncTrigger', sync } });
    await flow.createNode({
      type: 'data-mapping',
      config: {
        type: 'ts',
        code: `export default async (_data, ${directContext ? 'ctx' : '{ httpContext: ctx }'}) => {
        const { setImmediate } = require('node:timers/promises');
        await setImmediate();
        const model = ctx.db.getModel('${name}');
        ${body}
      }`,
      },
    });
    const state = {
      currentTenantId: tenantId,
      currentTenant: tenantId ? { id: tenantId } : null,
      currentUser: { id: user.id },
      currentRole: 'admin',
    };
    await plugin.trigger(
      flow,
      {},
      { ...(httpContext ? { httpContext: { db: app.db, state } } : {}), context: { state } },
    );
    await waitForWorkflowIdle(app);
    const [execution] = await flow.getExecutions();
    const [job] = await execution.getJobs();
    return { execution, job };
  }

  it('preserves persisted sequence options on appended collection fields', async () => {
    await app.db.getRepository('collections').create({
      context: {},
      values: {
        name: 'workflowNumberedRows',
        fields: [
          {
            name: 'number',
            type: 'sequence',
            patterns: [{ type: 'integer', options: { key: 42, start: 1, digits: 3 } }],
          },
        ],
      },
    });
    const { job } = await execute(`
      const record = await ctx.db.getRepository('collections').findOne({
        filter: { name: 'workflowNumberedRows' }, appends: ['fields'],
      });
      const numberField = record.fields.find(field => field.name === 'number');
      return {
        key: numberField.options.patterns[0].options.key,
        patterns: numberField.options.patterns,
        databaseHidden: numberField.db === undefined && numberField.constructor?.database === undefined,
        metadataHidden: numberField._options === undefined,
      };
    `);

    expect(job.status, JSON.stringify(job.result)).toBe(JOB_STATUS.RESOLVED);
    expect(job.result).toEqual({
      key: 42,
      patterns: [{ type: 'integer', options: { key: 42, start: 1, digits: 3 } }],
      databaseHidden: true,
      metadataHidden: true,
    });
  });

  it('loads a real print style by id through the workflow repository', async () => {
    const style = await app.db.getRepository('printStyles').create({
      values: {
        name: 'Workflow print style',
        margin: { top: 12 },
        size: 'A4',
        fontSize: '12',
        orientation: 'portrait',
        column: '1',
        comment: '',
      },
    });
    const { job } = await execute(`
      const repository = ctx.db.getRepository('printStyles');
      const style = await repository.findById(${style.id});
      const absent = await repository.findById(undefined);
      const empty = await repository.findById(null);
      let fallback = absent;
      if (!fallback) fallback = (await repository.find())[0];
      style.title = 'Selected company';
      fallback.title = 'Fallback company';
      return { name: style.name, margin: style.get('margin'), size: style.toJSON().size, absent, empty,
        title: style.title, fallbackName: fallback.name, fallbackTitle: fallback.title,
        jsonTitles: [style.toJSON().title, fallback.toJSON().title], styles: [style, fallback],
        databaseHidden: style.db === undefined && style.constructor?.database === undefined };
    `);

    expect(job.status, JSON.stringify(job.result)).toBe(JOB_STATUS.RESOLVED);
    expect(job.result).toEqual({
      name: 'Workflow print style',
      margin: { top: 12 },
      size: 'A4',
      absent: null,
      empty: null,
      title: 'Selected company',
      fallbackName: 'Workflow print style',
      fallbackTitle: 'Fallback company',
      jsonTitles: ['Selected company', 'Fallback company'],
      styles: [
        expect.objectContaining({ name: 'Workflow print style', title: 'Selected company' }),
        expect.objectContaining({ name: 'Workflow print style', title: 'Fallback company' }),
      ],
      databaseHidden: true,
    });
    const persisted = await app.db.getRepository('printStyles').findById(style.id);
    expect(persisted.get('name')).toBe('Workflow print style');
    expect(persisted.get('title')).toBeUndefined();
  });

  it('keeps findById on the saved tenant scope and the requested primary key', async () => {
    const [owned, foreign] = await app.db.getCollection(name).model.bulkCreate(
      [
        { label: 'owned by id', tenantId: 'A' },
        { label: 'foreign by id', tenantId: 'B' },
      ],
      { hooks: false },
    );
    const { job } = await execute(`
      const repository = ctx.db.getRepository('${name}');
      const owned = await repository.findById(${owned.id}, { fields: ['label'] });
      const foreign = await repository.findById(${foreign.id}, {
        hooks: false,
        context: { state: { currentTenantId: 'B', currentTenant: { id: 'B' } } },
      });
      const redirected = await repository.findById(${foreign.id}, { filterByTk: ${owned.id} });
      const filtered = await repository.findById(${owned.id}, { filter: { label: 'absent' } });
      return { label: owned.label, idHidden: owned.id === undefined, foreign, redirected, filtered };
    `);

    expect(job.status, JSON.stringify(job.result)).toBe(JOB_STATUS.RESOLVED);
    expect(job.result).toEqual({
      label: 'owned by id',
      idHidden: true,
      foreign: null,
      redirected: null,
      filtered: null,
    });
    const missing = await execute(`return ctx.db.getRepository('${name}').findById(${owned.id});`, { tenantId: null });
    expect(missing.job.status).toBe(JOB_STATUS.ERROR);
    expect(missing.job.result).toMatch(/tenant/i);
  });

  it('lets an afterResource script filter the live roles:check response using scoped model reads', async () => {
    const role = 'workflow-role-reader';
    const password = 'workflow-role-reader-password';
    await app.db.getRepository('roles').create({ values: { name: role, strategy: { actions: [] }, snippets: [] } });
    const actor = await app.db.getRepository('users').create({
      values: { username: role, password, roles: [role], tenants: ['A'], defaultTenantId: 'A' },
    });
    await app.db.getCollection(name).model.bulkCreate(
      [
        { label: 'visible', tenantId: 'A' },
        { label: 'hidden', tenantId: 'B' },
      ],
      { hooks: false },
    );
    await app.db.getCollection(sharedName).model.bulkCreate([{ label: 'visible' }, { label: 'hidden' }]);
    const flow = await app.db
      .getRepository('workflows')
      .create({ values: { enabled: true, type: 'syncTrigger', sync: true } });
    await flow.createNode({
      type: 'data-mapping',
      config: {
        type: 'ts',
        code: `export default async (_data, { httpContext: ctx }) => {
          const db = ctx.tego.db;
          const resource = ctx.action.resourceName;
          const action = ctx.action.actionName;
          const rows = await db.getCollection('${name}').model.findAll({ attributes: ['id', 'label'] });
          const members = await db.getCollection('${sharedName}').model.findAll({
            attributes: ['label'], where: { label: rows.map(row => row.label) },
          });
          const body = ctx.body.data || ctx.body;
          body.allowMenuItemIds = members.map(row => row.label);
          return [resource, action, ctx.state.currentUser.id, ctx.state.currentRole, ctx.state.currentTenantId];
        }`,
      },
    });
    const trigger = new ResourceEventTrigger(app);
    trigger.afterCreate({
      id: 1,
      type: 'afterResource',
      workflowKey: flow.key,
      code: '',
      options: { resourceName: 'roles', actionName: 'check', failurePolicy: 'block', useHttpContext: true },
    } as any);
    trigger.afterAllLoad();
    const login = await app
      .agent()
      .post('/auth:signIn')
      .set('X-Authenticator', 'basic')
      .send({ account: role, password });
    expect(login.status).toBe(200);
    const response = await app
      .agent()
      .get('/roles:check')
      .set('Authorization', 'Bearer ' + login.body.data.token)
      .set('X-Authenticator', 'basic')
      .set('X-Role', role)
      .set('X-Tenant-Id', 'A');

    expect(response.status, JSON.stringify(response.body.errors)).toBe(200);
    expect(response.body.data).toMatchObject({ role, allowMenuItemIds: ['visible'] });
    const [execution] = await flow.getExecutions();
    const [job] = await execution.getJobs();
    expect(job.status).toBe(JOB_STATUS.RESOLVED);
    expect(job.result).toEqual(['roles', 'check', actor.id, role, 'A']);
  });

  it('runs a blocking beforeResource guard on a list with ORM request state', async () => {
    const account = 'workflow-list-reader';
    const password = 'workflow-list-reader-password';
    const actor = await app.db.getRepository('users').create({
      values: { username: account, password, roles: ['admin'], tenants: ['A'], defaultTenantId: 'A' },
    });
    const department = await app.db.getRepository('departments').create({ values: { title: 'Workflow readers' } });
    await app.db.getRepository('departmentsUsers').create({
      values: { departmentId: department.id, userId: actor.id },
    });
    await app.db.getRepository('departmentsRoles').create({
      values: { departmentId: department.id, roleName: 'admin' },
    });
    const attachedRoles = await app.db.getCollection('roles').model.findAll({
      where: { name: 'admin' },
      include: [{ association: 'departments' }],
    });
    const attachRoleModels = (ctx) => {
      if (ctx.state.currentUser?.id === actor.id) ctx.state.attachRoles = attachedRoles;
    };
    app.on('acl:beforeSetCurrentRole', attachRoleModels);
    await app.db.getCollection(name).model.bulkCreate(
      [
        { label: 'visible guard row', tenantId: 'A' },
        { label: 'guard excluded row', tenantId: 'A' },
        { label: 'hidden guard row', tenantId: 'B' },
      ],
      { hooks: false },
    );
    const flow = await app.db
      .getRepository('workflows')
      .create({ values: { enabled: true, type: 'syncTrigger', sync: true } });
    await flow.createNode({
      type: 'data-mapping',
      config: {
        type: 'ts',
        code: `export default async (_data, { httpContext: ctx }) => {
          if (ctx.action.params.guardMode === 'block') throw new Error('Guard rejected request');
          const rows = await ctx.db.getCollection('${name}').model.findAll({ attributes: ['label'] });
          ctx.action.mergeParams({ filter: { label: 'visible guard row' } });
          return {
            tenantId: ctx.state.currentTenantId,
            labels: rows.map(row => row.label).sort(),
            roles: ctx.state.attachRoles.map(role => ({
              name: role.name,
              databaseHidden: role.db === undefined && role.constructor?.database === undefined,
              metadataHidden: role._options === undefined,
            })),
          };
        }`,
      },
    });
    const trigger = new ResourceEventTrigger(app);
    trigger.afterCreate({
      id: 1001,
      type: 'beforeResource',
      workflowKey: flow.key,
      code: '',
      options: { resourceName: name, actionName: 'list', failurePolicy: 'block', useHttpContext: true },
    } as any);
    trigger.afterAllLoad();

    const login = await app.agent().post('/auth:signIn').set('X-Authenticator', 'basic').send({ account, password });
    expect(login.status).toBe(200);
    const agent = app.agent() as ReturnType<typeof app.agent> & {
      set(field: string, value: string): void;
    };
    agent.set('Authorization', 'Bearer ' + login.body.data.token);
    agent.set('X-Authenticator', 'basic');
    agent.set('X-Role', 'admin');
    agent.set('X-Tenant-Id', 'A');
    let response;
    let blocked;
    try {
      response = await agent.resource(name).list({ appends: ['items'], pageSize: 20 });
      blocked = await agent.resource(name).list({ guardMode: 'block' });
    } finally {
      app.off('acl:beforeSetCurrentRole', attachRoleModels);
    }

    expect(response.status, JSON.stringify(response.body.errors)).toBe(200);
    expect(response.body.data.map((row) => row.label)).toEqual(['visible guard row']);
    const [execution] = await flow.getExecutions();
    const [job] = await execution.getJobs();
    expect(job.status, JSON.stringify(job.result)).toBe(JOB_STATUS.RESOLVED);
    expect(job.result).toEqual({
      tenantId: 'A',
      labels: ['guard excluded row', 'visible guard row'],
      roles: [{ name: 'admin', databaseHidden: true, metadataHidden: true }],
    });
    expect(blocked.status).toBe(500);
    expect(blocked.body.errors).toEqual([{ message: 'Error: Guard rejected request' }]);
  });

  it.each([true, false])('assigns both detail and summary inserts after an awaited script (sync=%s)', async (sync) => {
    const { job } = await execute(
      "return model.bulkCreate([{ label: 'detail' }, { label: 'summary', tenantId: null }]);",
      { sync },
    );
    expect(job.status, JSON.stringify(job.result)).toBe(JOB_STATUS.RESOLVED);
    expect((await app.db.getCollection(name).model.findAll()).map((row) => row.get('tenantId'))).toEqual(['A', 'A']);
    expect(job.result.map((row) => row.tenantId)).toEqual(['A', 'A']);
  });

  it('restores ctx.db for an async script without the original HTTP context', async () => {
    const { job } = await execute("return model.bulkCreate([{ label: 'queued' }]);", {
      sync: false,
      httpContext: false,
    });
    expect(job.status, JSON.stringify(job.result)).toBe(JOB_STATUS.RESOLVED);
    expect((await app.db.getCollection(name).model.findOne()).get('tenantId')).toBe('A');
  });

  it('supports the direct second-argument ctx.db contract after an asynchronous script boundary', async () => {
    const { job } = await execute("return model.bulkCreate([{ label: 'direct ctx' }]);", {
      sync: false,
      httpContext: false,
      directContext: true,
    });
    expect(job.status, JSON.stringify(job.result)).toBe(JOB_STATUS.RESOLVED);
    expect((await app.db.getCollection(name).model.findOne()).get('tenantId')).toBe('A');
  });

  it('uses only persisted execution identity when a queued execution is loaded into a fresh processor', async () => {
    const { execution } = await execute("return model.bulkCreate([{ label: 'persisted' }]);", { sync: false });
    await app.db.getCollection(name).model.destroy({ where: {}, hooks: false });
    await app.db.getRepository('jobs').destroy({ filter: { executionId: execution.id } });
    await execution.update({ status: EXECUTION_STATUS.STARTED });
    const reloaded = await app.db.getModel<ExecutionModel>('executions').findByPk(execution.id);
    const processor = plugin.createProcessor(reloaded, {});
    await processor.start();
    const [job] = await execution.getJobs();
    expect(job.status, JSON.stringify(job.result)).toBe(JOB_STATUS.RESOLVED);
    expect((await app.db.getCollection(name).model.findOne()).get('tenantId')).toBe('A');
  });

  it.each([
    "{ hooks: false, fields: ['label'] }",
    "{ individualHooks: true, context: { state: { currentTenant: { id: 'B' } } } }",
  ])('uses saved execution ownership despite native options: %s', async (options) => {
    const { job } = await execute(`return model.bulkCreate([{ label: 'options', tenantId: 'B' }], ${options});`);
    expect(job.status, JSON.stringify(job.result)).toBe(JOB_STATUS.RESOLVED);
    expect((await app.db.getCollection(name).model.findOne()).get('tenantId')).toBe('A');
  });

  it('does not allow native bulk hooks to replace insertion ownership', async () => {
    const model = app.db.getCollection(name).model;
    model.addHook('beforeBulkCreate', 'mutate-owner', (rows, options) => {
      rows.forEach((row) => {
        row.set('tenantId', 'B');
        row.set('label', 'native-hook-ran');
      });
      Object.assign(options, { context: { state: { currentTenant: { id: 'B' } } } });
      options.fields = ['label'];
    });
    try {
      const { job } = await execute("return model.bulkCreate([{ label: 'hook' }]);");
      expect(job.status, JSON.stringify(job.result)).toBe(JOB_STATUS.RESOLVED);
      expect((await model.findOne()).get('tenantId')).toBe('A');
      expect((await model.findOne()).get('label')).toBe('native-hook-ran');
    } finally {
      model.removeHook('beforeBulkCreate', 'mutate-owner');
    }
  });

  it('rejects missing tenant identity before inserting', async () => {
    const { job } = await execute("return model.bulkCreate([{ label: 'missing' }]);", { tenantId: null });
    expect(job.status).toBe(JOB_STATUS.ERROR);
    expect(await app.db.getCollection(name).model.count()).toBe(0);
  });

  it('rechecks the persisted actor role before inserting', async () => {
    try {
      await app.db.getRepository('users').update({ filterByTk: user.id, values: { roles: [] } });
      const { job } = await execute("return model.bulkCreate([{ label: 'revoked' }]);");
      expect(job.status).toBe(JOB_STATUS.ERROR);
      expect(await app.db.getCollection(name).model.count()).toBe(0);
    } finally {
      await app.db.getRepository('users').update({ filterByTk: user.id, values: { roles: ['admin'] } });
    }
  });

  it('keeps shared bulkCreate but denies raw SQL from workflow scripts', async () => {
    const { job } = await execute(
      `
      await ctx.db.getModel('${sharedName}').bulkCreate([{ label: 'shared' }]);
      return ctx.db.sequelize.query('SELECT 1 AS value');
    `,
      { tenantId: null },
    );
    expect(job.status).toBe(JOB_STATUS.ERROR);
    expect((await app.db.getCollection(sharedName).model.findOne()).get('label')).toBe('shared');
  });

  it('does not expose the original application database through script options', async () => {
    await app.db
      .getCollection(name)
      .model.bulkCreate([{ label: 'foreign app database row', tenantId: 'B' }], { hooks: false });
    const { job } = await execute(`return ctx.plugin.app.db.getCollection('${name}').model.destroy({ where: {} });`, {
      directContext: true,
    });

    expect(job.status).toBe(JOB_STATUS.ERROR);
    expect(await app.db.getCollection(name).model.count({ where: { tenantId: 'B' } })).toBe(1);
  });

  it('rejects raw SQL and unscoped model or repository methods from tenant workflows', async () => {
    const model = app.db.getCollection(name).model;
    await model.bulkCreate([{ label: 'foreign raw row', tenantId: 'B' }], { hooks: false });

    const rawSql = await execute(`return ctx.db.sequelize.query('DELETE FROM "${name}"');`, { directContext: true });
    expect(rawSql.job.status).toBe(JOB_STATUS.ERROR);
    expect(await model.count({ where: { tenantId: 'B' } })).toBe(1);

    const repositoryDestroy = await execute(`return ctx.db.getRepository('${name}').destroy({ filter: {} });`, {
      directContext: true,
    });
    expect(repositoryDestroy.job.status).toBe(JOB_STATUS.ERROR);
    expect(await model.count({ where: { tenantId: 'B' } })).toBe(1);

    const modelDestroy = await execute(`return ctx.db.getModel('${name}').destroy({ where: {} });`, {
      directContext: true,
    });
    expect(modelDestroy.job.status).toBe(JOB_STATUS.ERROR);
    expect(await model.count({ where: { tenantId: 'B' } })).toBe(1);
  });

  it('rejects conflict-update bulkCreate rather than changing an existing foreign row', async () => {
    await app.db.getCollection(name).model.bulkCreate([{ id: 99, label: 'foreign', tenantId: 'B' }], { hooks: false });
    const { job } = await execute(
      "return model.bulkCreate([{ id: 99, label: 'changed' }], { updateOnDuplicate: ['label'] });",
    );
    expect(job.status).toBe(JOB_STATUS.ERROR);
    expect((await app.db.getCollection(name).model.findByPk(99)).get('label')).toBe('foreign');
  });

  it('preserves the bulk insertion transaction and rolls back its rows on failure', async () => {
    const { job } = await execute(`return model.sequelize.transaction(async transaction => {
      await model.bulkCreate([{ label: 'rollback' }], { transaction });
      throw new Error('rollback script insert');
    });`);
    expect(job.status).toBe(JOB_STATUS.ERROR);
    expect(await app.db.getCollection(name).model.count()).toBe(0);
  });

  it('rechecks actor membership after an asynchronous native bulk hook', async () => {
    const model = app.db.getCollection(name).model;
    model.addHook('beforeBulkCreate', 'revoke-bulk-writer', async () => {
      await app.db.getRepository('users').update({ filterByTk: user.id, values: { roles: [] } });
    });
    try {
      const { job } = await execute("return model.bulkCreate([{ label: 'revoked-by-hook' }]);");
      expect(job.status).toBe(JOB_STATUS.ERROR);
      expect(await model.count()).toBe(0);
    } finally {
      model.removeHook('beforeBulkCreate', 'revoke-bulk-writer');
      await app.db.getRepository('users').update({ filterByTk: user.id, values: { roles: ['admin'] } });
    }
  });

  it('rejects nested bulk inserts outside the flat insertion context contract', async () => {
    const { job } = await execute("return model.bulkCreate([{ label: 'nested' }], { include: [] });");
    expect(job.status).toBe(JOB_STATUS.ERROR);
    expect(await app.db.getCollection(name).model.count()).toBe(0);
  });

  it.each(['create', 'updateOrCreate'])(
    'supplies saved context to repository %s after an async script without HTTP context',
    async (method) => {
      const { job } = await execute(
        `return ctx.db.getRepository('${name}').${method}({
      values: { label: 'repository insert', recordKey: 'record-1' }, filterKeys: ['recordKey'],
    });`,
        { sync: false, httpContext: false, directContext: true },
      );
      expect(job.status, JSON.stringify(job.result)).toBe(JOB_STATUS.RESOLVED);
      expect((await app.db.getCollection(name).model.findOne()).get('tenantId')).toBe('A');
    },
  );

  it('keeps repository updateOrCreate lookup scoped when a foreign row has the same filter key', async () => {
    await app.db
      .getCollection(name)
      .model.bulkCreate([{ id: 99, label: 'foreign', recordKey: 'record-1', tenantId: 'B' }], { hooks: false });
    const { job } = await execute(
      `return ctx.db.getRepository('${name}').updateOrCreate({
      values: { label: 'own', recordKey: 'record-1', tenantId: 'B' }, filterKeys: ['recordKey'],
    });`,
      { sync: false, httpContext: false },
    );
    expect(job.status, JSON.stringify(job.result)).toBe(JOB_STATUS.RESOLVED);
    expect((await app.db.getCollection(name).model.findByPk(99)).get('label')).toBe('foreign');
    const rows = await app.db.getCollection(name).model.findAll({ where: { tenantId: 'A' } });
    expect(rows.map((row) => row.get('label'))).toEqual(['own']);
  });

  it('propagates repository upsert context to newly created associated items and the later update', async () => {
    const { job } = await execute(
      `
      const repository = ctx.db.getRepository('${name}');
      await repository.updateOrCreate({ values: { recordKey: 'quote-1', label: 'quote', items: [{ label: 'line' }] }, filterKeys: ['recordKey'] });
      return repository.updateOrCreate({ values: { recordKey: 'quote-1', label: 'updated quote' }, filterKeys: ['recordKey'] });
    `,
      { sync: false, httpContext: false, directContext: true },
    );
    expect(job.status, JSON.stringify(job.result)).toBe(JOB_STATUS.RESOLVED);
    const parent = await app.db.getCollection(name).model.findOne();
    const child = await app.db.getCollection(itemsName).model.findOne();
    expect(parent.get('label')).toBe('updated quote');
    expect(parent.get('tenantId')).toBe('A');
    expect(child.get('tenantId')).toBe('A');
    expect(child.get('parentId')).toBe(parent.get('id'));
  });

  it('overrides explicit repository context and ownership even with hooks disabled', async () => {
    const { job } = await execute(
      `return ctx.db.getRepository('${name}').create({
      values: { label: 'explicit context', tenantId: 'B' }, hooks: false,
      context: { state: { currentTenant: { id: 'B' } } },
    });`,
      { sync: false, httpContext: false },
    );
    expect(job.status, JSON.stringify(job.result)).toBe(JOB_STATUS.RESOLVED);
    expect((await app.db.getCollection(name).model.findOne()).get('tenantId')).toBe('A');
  });

  it('does not let scripts mutate the saved tenant object used for subsequent reads', async () => {
    await app.db
      .getCollection(name)
      .model.bulkCreate([{ label: 'foreign nested state', tenantId: 'B' }], { hooks: false });

    const { job } = await execute(
      `
      ctx.httpContext.state.currentTenant.id = 'B';
      return ctx.db.getRepository('${name}').find({});
    `,
      { sync: false, httpContext: false, directContext: true },
    );

    expect(job.status, JSON.stringify(job.result)).toBe(JOB_STATUS.ERROR);
    expect(JSON.stringify(job.result)).toMatch(/read only|readonly|Cannot assign to read only/i);
    expect(
      (await app.db.getCollection(name).model.findAll({ where: { tenantId: 'B' } })).map((row) => row.get('label')),
    ).toEqual(['foreign nested state']);
  });

  it('removes ORM database references from repository, model, and nested association results', async () => {
    const model = app.db.getCollection(name).model;
    const [owner] = await model.bulkCreate([{ label: 'owned result instance', tenantId: 'A' }], { hooks: false });
    await model.bulkCreate([{ label: 'foreign result instance', tenantId: 'B' }], { hooks: false });
    await app.db
      .getCollection(itemsName)
      .model.bulkCreate([{ label: 'nested result instance', parentId: owner.id, tenantId: 'A' }], { hooks: false });

    const { job } = await execute(
      `
      const repository = ctx.db.getRepository('${name}');
      const created = await repository.create({ values: { label: 'created result instance' } });
      const bulk = await ctx.db.getModel('${name}').bulkCreate([{ label: 'bulk result instance' }]);
      const updated = await repository.update({
        filterByTk: created.get('id'),
        values: { label: 'updated result instance' },
      });
      const upserted = await repository.updateOrCreate({
        values: { label: 'upserted result instance', recordKey: 'upsert-1' },
        filterKeys: ['recordKey'],
      });
      const row = await repository.findOne({
        filter: { label: 'owned result instance' },
        appends: ['items'],
      });
      return [created, ...bulk, ...updated, upserted, row, ...(row.items || [])].map((record) => ({
        databaseHidden: record.db === undefined,
        staticDatabaseHidden: record.constructor?.database === undefined,
        directLabel: record.label,
        getLabel: record.get('label'),
        dataLabel: record.getDataValue('label'),
        jsonLabel: record.toJSON().label,
      }));
      `,
      { sync: false, httpContext: false, directContext: true },
    );

    expect(job.status, JSON.stringify(job.result)).toBe(JOB_STATUS.RESOLVED);
    expect(job.result).toHaveLength(6);
    expect(job.result.every((record) => record.databaseHidden && record.staticDatabaseHidden)).toBe(true);
    expect(job.result.map((record) => record.directLabel)).toEqual([
      'created result instance',
      'bulk result instance',
      'updated result instance',
      'upserted result instance',
      'owned result instance',
      'nested result instance',
    ]);
    expect(job.result.map((record) => record.getLabel)).toEqual(job.result.map((record) => record.directLabel));
    expect(job.result.map((record) => record.dataLabel)).toEqual(job.result.map((record) => record.directLabel));
    expect(job.result.map((record) => record.jsonLabel)).toEqual(job.result.map((record) => record.directLabel));
  });
});
