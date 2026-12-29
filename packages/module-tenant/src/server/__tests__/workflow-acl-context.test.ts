import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { Database, SequelizeDataSource } from '@tego/server';

import { CustomActionTrigger } from '../../../../module-event-source/src/server/trigger/CustomctionTrigger';
import WorkflowPlugin, { JOB_STATUS } from '../../../../module-workflow/src/server';
import { waitForWorkflowIdle } from '../../../../module-workflow/src/server/__tests__/utils';
import { ScriptInstruction } from '../../../../module-workflow/src/server/features/script/script.instruction';
import workflowTestTriggers from '../../../../plugin-workflow-test/src/server/triggers';
import { applyTenantFilterToContext } from '../helpers/tenant-filter';
import { createTenantApp } from './utils';

describe('workflow script ACL context', () => {
  let app: Awaited<ReturnType<typeof createTenantApp>>;
  let plugin: WorkflowPlugin;
  let user: { id: number };
  let foreignDb: Database;
  let sourceId = 2000;
  const collectionName = 'workflowSummaryEntries';
  const role = 'workflow-summary-reader';
  const permission = {
    role,
    resource: collectionName,
    action: 'list',
    params: {
      filter: { status: 'visible' },
      fields: ['label', 'status', 'id', 'createdAt', 'updatedAt'],
      appends: [],
    },
  };

  beforeAll(async () => {
    app = await createTenantApp({
      database: { dialect: 'sqlite', storage: ':memory:' },
      extraPlugins: [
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
    app.modules['@tachybase/module-tenant'] = { applyTenantFilterToContext };
    plugin = app.pm.get('workflow') as WorkflowPlugin;
    plugin.registerInstruction('script', ScriptInstruction);
    foreignDb = new Database({ dialect: 'sqlite', storage: ':memory:', logging: false });
    await app.dataSourceManager.add(
      new SequelizeDataSource({ name: 'workflowOtherSource', collectionManager: { database: foreignDb } }),
    );
    await app.db.getRepository('tenants').create({ values: { id: 'A', name: 'A', enabled: true } });
    await app.db.getRepository('roles').create({ values: { name: role, strategy: { actions: [] }, snippets: [] } });
    user = await app.db.getRepository('users').create({
      values: { username: role, roles: [role], tenants: ['A'], defaultTenantId: 'A' },
    });
    await app.db.getRepository('collections').create({
      context: {},
      values: {
        name: collectionName,
        tenancy: 'tenantScoped',
        createdBy: true,
        fields: [
          { name: 'label', type: 'string' },
          { name: 'status', type: 'string' },
        ],
      },
    });
    await app.db.getCollection(collectionName).model.bulkCreate(
      [
        { label: 'visible summary row', status: 'visible', tenantId: 'A', createdById: user.id },
        { label: 'role excluded row', status: 'hidden', tenantId: 'A' },
        { label: 'tenant excluded row', status: 'visible', tenantId: 'B' },
        { label: 'request excluded row', status: 'visible', tenantId: 'A' },
      ],
      { hooks: false },
    );
  });

  beforeEach(() => {
    app.acl.getRole(role).grantAction(`${collectionName}:list`, {
      filter: { status: 'visible' },
      fields: ['label', 'status'],
    });
  });
  afterEach(() => waitForWorkflowIdle(app));
  afterAll(async () => {
    await foreignDb?.close();
    await app?.destroy();
  });

  async function createFlow(code: string, instruction = 'data-mapping') {
    const flow = await app.db
      .getRepository('workflows')
      .create({ values: { enabled: true, type: 'syncTrigger', sync: true } });
    await flow.createNode({
      type: instruction,
      config: {
        type: 'ts',
        code: `import { applyTenantFilterToContext } from '@tachybase/module-tenant';
          export default async (_data, scriptOptions) => { const { httpContext: ctx } = scriptOptions; ${code} }`,
      },
    });
    return flow;
  }

  async function group(code: string, instruction = 'data-mapping') {
    const flow = await createFlow(code, instruction);
    const id = ++sourceId;
    const resourceName = `workflowSummaryAction${id}`;
    new CustomActionTrigger(app).load({
      id,
      code: '',
      workflowKey: flow.key,
      options: { resourceName, actionName: 'group', failurePolicy: 'block' },
    } as any);
    const response = await app
      .agent()
      .login(user)
      .post(`/${resourceName}:group`)
      .set('X-Role', role)
      .set('X-Tenant-Id', 'A')
      .send({ filter: { label: { $ne: 'request excluded row' } } });
    const [execution] = await flow.getExecutions();
    const [job] = await execution.getJobs();
    return { response, job };
  }

  async function runWithContext(code: string, instruction: string, options: Record<string, unknown>) {
    const flow = await createFlow(code, instruction);
    await plugin.trigger(flow, {}, options);
    await waitForWorkflowIdle(app);
    const [execution] = await flow.getExecutions();
    const [job] = await execution.getJobs();
    return job;
  }

  it.each(['data-mapping', 'script'])('preserves application extensions and their receivers in %s', async (type) => {
    const tego = Object.assign(
      Object.create({
        describeRequest() {
          return { label: `${this.requestExtension.prefix}:complete`, db: this.db };
        },
      }),
      { db: app.db, requestExtension: { prefix: 'custom-service' } },
    );
    const state = { currentTenantId: 'A', currentUser: { id: user.id, nickname: 'request-user' }, currentRole: role };
    const job = await runWithContext(
      `const description = ctx.tego.describeRequest();
      return [description.label, description.db === ctx.db, ctx.state.currentUser.nickname,
        scriptOptions.plugin.name, scriptOptions.plugin.app.db === scriptOptions.db,
        scriptOptions.plugin.db === scriptOptions.db,
        ctx.plugin === undefined, scriptOptions.context.state === ctx.state];`,
      type,
      { context: { state }, httpContext: { db: app.db, tego, state } },
    );

    expect(job.status, JSON.stringify(job.result)).toBe(JOB_STATUS.RESOLVED);
    expect(job.result).toEqual(['custom-service:complete', true, 'request-user', 'workflow', true, true, true, true]);
  });

  it.each(['data-mapping', 'script'])('preserves request state event methods and updates in %s', async (type) => {
    const requestEvent = {
      labels: ['requested'],
      append(label: string) {
        this.labels.push(label);
        return this.labels.join(':');
      },
    };
    const state = {
      currentTenantId: 'A',
      currentUser: { id: user.id },
      currentRole: role,
      requestEvent,
      requestPhase: 'requested',
    };
    const job = await runWithContext(
      `ctx.state.requestPhase = 'processed'; return ctx.state.requestEvent.append('processed');`,
      type,
      { context: { state }, httpContext: { db: app.db, state } },
    );

    expect(job.status, JSON.stringify(job.result)).toBe(JOB_STATUS.RESOLVED);
    expect(job.result).toBe('requested:processed');
    expect(requestEvent.labels).toEqual(['requested', 'processed']);
    expect(state.requestPhase).toBe('processed');
  });

  it.each(['data-mapping', 'script'])(
    'preserves separate event and HTTP contexts with response updates in %s',
    async (type) => {
      const state = { currentTenantId: 'A', currentUser: { id: user.id }, currentRole: role };
      const context = {
        db: app.db,
        state: { ...state, eventOnly: 'event-private', currentUser: { id: user.id, nickname: 'event-user' } },
        source: 'database-event',
      };
      const request = new IncomingMessage(new Socket());
      request.method = 'GET';
      request.url = '/workflow?initial=yes';
      const httpContext = Object.assign(app['_koa'].createContext(request, new ServerResponse(request)), {
        db: app.db,
        state: { ...state, requestOnly: 'request-private', currentUser: { id: user.id, nickname: 'request-user' } },
        source: 'http-request',
        status: 200,
        body: { pending: true },
      });
      const job = await runWithContext(
        `ctx.status = 202;
      ctx.body = { accepted: true };
      const directResponse = [ctx.status, ctx.body.accepted];
      ctx.response.status = 207;
      ctx.response.body = { acceptedByResponse: true };
      ctx.request.query = { request: 'replaced' };
      ctx.query = { ...ctx.query, context: 'replaced' };
      ctx.query.incremental = 'updated';
      return [scriptOptions.context.source, ctx.source, scriptOptions.context === ctx,
        scriptOptions.context.state.eventOnly, ctx.state.requestOnly,
        scriptOptions.context.state.requestOnly === undefined, ctx.state.eventOnly === undefined,
        scriptOptions.context.state.currentUser.nickname, ctx.state.currentUser.nickname,
        directResponse, ctx.response.ctx === ctx, ctx.request.ctx === ctx];`,
        type,
        { context, httpContext },
      );

      expect(job.status, JSON.stringify(job.result)).toBe(JOB_STATUS.RESOLVED);
      expect(job.result).toEqual([
        'database-event',
        'http-request',
        false,
        'event-private',
        'request-private',
        true,
        true,
        'event-user',
        'request-user',
        [202, true],
        true,
        true,
      ]);
      expect(httpContext.status).toBe(207);
      expect(httpContext.body).toEqual({ acceptedByResponse: true });
      expect(httpContext.query).toEqual({ request: 'replaced', context: 'replaced', incremental: 'updated' });
      request.destroy();
    },
  );

  it.each(['data-mapping', 'script'])('retains ACL and tenant filters in a custom %s summary action', async (type) => {
    const { response, job } = await group(
      `
      const can = ctx.tego.acl.can({ role: ctx.state.currentRole, resource: '${collectionName}', action: 'list' });
      if (!can) throw new Error('List denied');
      const collection = ctx.tego.db.getCollection('${collectionName}');
      const options = applyTenantFilterToContext(ctx, collection, 'list', {
        fields: can.params.fields,
        appends: ['createdBy'],
        filter: { $and: [ctx.action.params.values.filter, can.params?.filter || {}] },
        sort: ['id'],
      });
      const rows = await collection.repository.find({ ...options, context: ctx });
      const data = rows.map(row => row.toJSON());
      ctx.body = { can, labels: data.map(row => row.label), creatorIds: data.map(row => row.createdBy?.id) };
    `,
      type,
    );

    expect(response.status, JSON.stringify(response.body.errors)).toBe(200);
    expect(job.status, JSON.stringify(job.result)).toBe(JOB_STATUS.RESOLVED);
    expect(response.body.data).toEqual({
      can: permission,
      labels: ['visible summary row'],
      creatorIds: [user.id],
    });
  });

  it('preserves a denied ACL decision for a custom workflow action', async () => {
    app.acl.getRole(role).revokeAction(`${collectionName}:list`);
    const { response, job } = await group(`
      const can = ctx.tego.acl.can({ role: ctx.state.currentRole, resource: '${collectionName}', action: 'list' });
      ctx.body = { can };
    `);

    expect(response.status, JSON.stringify(response.body.errors)).toBe(200);
    expect(job.status, JSON.stringify(job.result)).toBe(JOB_STATUS.RESOLVED);
    expect(response.body.data).toEqual({ can: null });
  });

  it('keeps script changes to permission results separate from the application ACL', async () => {
    const { response } = await group(`
      const query = { role: ctx.state.currentRole, resource: '${collectionName}', action: 'list' };
      const can = ctx.tego.acl.can(query);
      can.params.filter.status = 'hidden';
      can.params.fields.push('tenantId');
      ctx.body = {
        can: ctx.tego.acl.can(query),
        aclMutationHidden: ctx.tego.acl.define === undefined && ctx.tego.acl.getRole === undefined,
        applicationHidden: ctx.tego.app === undefined && ctx.app === undefined && ctx.plugin === undefined,
      };
    `);

    expect(response.status, JSON.stringify(response.body.errors)).toBe(200);
    expect(response.body.data).toEqual({ can: permission, aclMutationHidden: true, applicationHidden: true });
    expect(app.acl.can({ role, resource: collectionName, action: 'list' })).toEqual(permission);
  });

  it('uses the execution identity for ACL queries without an HTTP request', async () => {
    const flow = await createFlow(`
      return ctx.tego.acl.can({ role: ctx.state.currentRole, resource: '${collectionName}', action: 'list' });
    `);
    await plugin.trigger(
      flow,
      {},
      { context: { state: { currentTenantId: 'A', currentUser: { id: user.id }, currentRole: role } } },
    );
    await waitForWorkflowIdle(app);
    const [execution] = await flow.getExecutions();
    const [job] = await execution.getJobs();

    expect(job.status, JSON.stringify(job.result)).toBe(JOB_STATUS.RESOLVED);
    expect(job.result).toEqual(permission);
  });

  it('finds the main data source with scoped collection reads and resource services', async () => {
    const { response } = await group(`
      const sources = ctx.tego.dataSourceManager.dataSources;
      const source = sources.get('main');
      const workflowPlugin = ctx.tego.pm.get('workflow');
      const rows = await source.collectionManager.getCollection('${collectionName}').repository.find({
        filter: { status: 'visible' }, sort: ['id'], context: ctx,
      });
      ctx.body = {
        name: source.name,
        exists: sources.has('main'),
        labels: rows.map(row => row.toJSON().label),
        databaseBound: source.collectionManager.db === ctx.db,
        pluginBound: workflowPlugin === scriptOptions.plugin && workflowPlugin.app.db === ctx.db
          && workflowPlugin.db === ctx.db,
        registryMutationHidden: sources.set === undefined && sources.delete === undefined,
        resourceServices: Boolean(source.resourceManager) && ctx.tego.resourcer === source.resourceManager,
        servicesHidden: source.resourceManager.db === undefined && source.resourceManager.app === undefined
          && source.options === undefined
          && source.collectionManager.options === undefined && source.acl.define === undefined,
      };
    `);

    expect(response.status, JSON.stringify(response.body.errors)).toBe(200);
    expect(response.body.data).toEqual({
      name: 'main',
      exists: true,
      labels: ['visible summary row', 'request excluded row'],
      databaseBound: true,
      pluginBound: true,
      registryMutationHidden: true,
      resourceServices: true,
      servicesHidden: true,
    });
  });

  it('keeps missing data sources absent instead of falling back to main', async () => {
    const { response } = await group(`
      const sources = ctx.tego.dataSourceManager.dataSources;
      ctx.body = { exists: sources.has('missing'), absent: sources.get('missing') === undefined };
    `);

    expect(response.status, JSON.stringify(response.body.errors)).toBe(200);
    expect(response.body.data).toEqual({ exists: false, absent: true });
  });

  it('does not give another registered data source the current database or ACL', async () => {
    const { response } = await group(`
      const sources = ctx.tego.dataSourceManager.dataSources;
      const source = sources.get('workflowOtherSource');
      ctx.body = {
        name: source.name,
        exists: sources.has('workflowOtherSource'),
        databaseHidden: source.db === undefined && source.collectionManager === undefined,
        aclHidden: source.acl === undefined,
        servicesHidden: source.options === undefined && source.resourceManager === undefined,
      };
    `);

    expect(response.status, JSON.stringify(response.body.errors)).toBe(200);
    expect(response.body.data).toEqual({
      name: 'workflowOtherSource',
      exists: true,
      databaseHidden: true,
      aclHidden: true,
      servicesHidden: true,
    });
  });
});
