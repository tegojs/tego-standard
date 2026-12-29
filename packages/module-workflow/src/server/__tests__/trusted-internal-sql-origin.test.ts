import { createMockServer, type MockServer } from '@tachybase/test';
import { Plugin } from '@tego/server';

import { EXECUTION_STATUS, JOB_STATUS } from '../constants';
import SQLInstruction from '../features/sql/SQLInstruction';
import { waitForFastAssertion, waitForWorkflowIdle } from './utils';

const ROLE = 'internal-sql-business-user';

class RequestFixture extends Plugin {
  async load() {
    this.app.authManager.setUserStatusService({
      async checkUserStatus() {
        return {
          allowed: true,
          status: 'active',
          statusInfo: { title: 'Active', color: 'green', allowLogin: true },
          errorMessage: '',
          isExpired: false,
        };
      },
      async setUserStatusCache() {},
      async getUserStatusFromCache() {
        return null;
      },
      getUserStatusCacheKey(userId: number) {
        return `internal-sql-user-status:${userId}`;
      },
      async restoreUserStatus() {},
      async clearUserStatusCache() {},
      async recordStatusHistoryIfNotExists() {},
    });
    this.app.resourcer.use(
      async (ctx, next) => {
        ctx.state.currentTenantId = 'tenant-a';
        ctx.state.currentTenant = { id: 'tenant-a' };
        await next();
      },
      { tag: 'internal-sql-test-tenant', after: 'auth', before: 'acl' },
    );
  }
}

describe('trusted internal SQL execution origins', () => {
  let app: MockServer;
  let plugin: any;
  let user: any;
  let author: any;

  const businessAgent = () => app.agent().login(user);

  beforeAll(async () => {
    app = await createMockServer({
      acl: true,
      registerActions: true,
      database: { dialect: 'sqlite', storage: ':memory:' },
      plugins: [
        'acl',
        'error-handler',
        'users',
        'ui-schema-storage',
        'collection-manager',
        'auth',
        'data-source-manager',
        'workflow',
        RequestFixture,
      ],
    });
    app.db.collection({
      name: 'internalSqlSources',
      fields: [
        { name: 'label', type: 'string' },
        { name: 'scheduledAt', type: 'date' },
      ],
    });
    app.db.collection({
      name: 'internalSqlResults',
      timestamps: false,
      fields: [
        { name: 'label', type: 'string' },
        { name: 'tenantId', type: 'string' },
      ],
    });
    await app.db.sync();
    await app.db.getRepository('roles').create({ values: { name: ROLE, strategy: { actions: [] }, snippets: [] } });
    user = await app.db.getRepository('users').create({
      values: { username: ROLE, password: 'internal-sql-password', roles: [ROLE] },
    });
    author = await app.db.getRepository('users').findOne({ filter: { specialRole: 'root' } });
    expect(author).toBeTruthy();
    expect(app.acl.getRole(ROLE).effectiveSnippets().allowed).not.toContain('pm.workflow.sql');
    app.acl.allow('internalSqlSources', 'create', 'loggedIn');
    app.acl.allow('workflows', ['test', 'retry'], 'loggedIn');
    app.acl.allow('executions', 'retry', 'loggedIn');
    plugin = app.pm.get('workflow');
  });

  beforeEach(async () => {
    await app.db.getRepository('workflows').update({ values: { enabled: false }, filter: {} });
    await waitForWorkflowIdle(app);
    await app.db.getRepository('jobs').destroy({ filter: {} });
    await app.db.getRepository('executions').destroy({ filter: {} });
    await app.db.getRepository('workflows').destroy({ filter: {} });
    await app.db.getRepository('internalSqlSources').destroy({ filter: {} });
    await app.db.getRepository('internalSqlResults').destroy({ filter: {} });
  });

  afterAll(async () => {
    await app?.destroy();
  });

  async function configure(type: 'collection' | 'schedule', sync = false) {
    const workflow = await app.db.getRepository('workflows').create({
      values: {
        title: 'Authorized internal SQL',
        type,
        sync,
        enabled: false,
        config:
          type === 'collection'
            ? { collection: 'internalSqlSources', mode: 1 }
            : { collection: 'internalSqlSources', mode: 1, startsOn: { field: 'scheduledAt' } },
      },
    });
    const configured = await app
      .agent()
      .login(author)
      .resource('workflows.nodes', workflow.id)
      .create({
        values: {
          type: 'sql',
          config: {
            sql: "INSERT INTO internalSqlResults (label, tenantId) VALUES ('{{$context.data.label}}', '{{$tenantContext.currentTenantId}}')",
          },
        },
      });
    expect(configured.status, JSON.stringify(configured.body)).toBe(200);
    await workflow.update({ enabled: true });
    return {
      workflow,
      node: await app.db.getRepository('flow_nodes').findOne({ filterByTk: configured.body.data.id }),
    };
  }

  async function save(label: string, scheduledAt?: Date) {
    const response = await businessAgent().resource('internalSqlSources').create({ values: { label, scheduledAt } });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    return response.body.data;
  }

  async function completed(workflow: any) {
    let execution: any;
    await waitForFastAssertion(async () => {
      [execution] = await workflow.getExecutions({ order: [['id', 'DESC']] });
      expect(execution).toBeTruthy();
      expect(execution.status).not.toBe(EXECUTION_STATUS.STARTED);
      expect(execution.status).not.toBe(EXECUTION_STATUS.QUEUEING);
    }, 5000);
    return execution;
  }

  it.each([true, false])('executes authored SQL after a real low-privilege business save (sync=%s)', async (sync) => {
    const { workflow } = await configure('collection', sync);
    const saved = await save(`saved-${sync}`);
    const execution = await completed(workflow);
    expect(execution.get('authContext')).toMatchObject({ currentRole: ROLE, currentUserId: user.id });
    expect(execution.get('tenantContext')).toMatchObject({ currentTenantId: 'tenant-a' });
    expect(execution.context.data.id).toBe(saved.id);
    const jobs = await execution.getJobs();
    expect(jobs.map((job) => [job.status, job.result])).toEqual([[JOB_STATUS.RESOLVED, expect.anything()]]);
    expect(await app.db.getRepository('internalSqlResults').find({ raw: true })).toMatchObject([
      { label: `saved-${sync}`, tenantId: 'tenant-a' },
    ]);
    expect(execution.executionOrigin).toBe('collection-event');
  });

  it('executes the real date-field timer with its saved low-privilege actor and tenant', async () => {
    const { workflow } = await configure('schedule');
    await save('dated-save', new Date(Math.ceil((Date.now() + 1400) / 1000) * 1000));
    const execution = await completed(workflow);
    expect(execution.get('authContext')).toMatchObject({ currentRole: ROLE, currentUserId: user.id });
    expect(execution.get('tenantContext')).toMatchObject({ currentTenantId: 'tenant-a' });
    expect((await execution.getJobs()).map((job) => [job.status, job.result])).toEqual([
      [JOB_STATUS.RESOLVED, expect.anything()],
    ]);
    expect(await app.db.getRepository('internalSqlResults').find({ raw: true })).toMatchObject([
      { label: 'dated-save', tenantId: 'tenant-a' },
    ]);
    expect(execution.executionOrigin).toBe('date-field-schedule');
  });

  it.each(['executions', 'workflows'])(
    'restores internal recovery provenance while %s:retry starts a new request execution',
    async (resource) => {
      const { workflow, node } = await configure('collection');
      await save('recoverable');
      const execution = await completed(workflow);
      const persisted = await app.db.getRepository('executions').findOne({ filterByTk: execution.id });
      const recovered = plugin.createProcessor(persisted);
      recovered.nodesMap.set(node.id, node);
      const instruction = Object.create(SQLInstruction.prototype);
      instruction.workflow = plugin;
      await expect(instruction.run(node, {}, recovered)).resolves.toMatchObject({ status: JOB_STATUS.RESOLVED });
      const childWorkflow = await app.db.getRepository('workflows').create({
        values: { type: 'collection', sync: true, config: { collection: 'internalSqlSources', mode: 1 } },
      });
      const child = await plugin.trigger(childWorkflow, {}, recovered.options);
      expect(child.execution.executionOrigin).toBe('collection-event');
      expect(await app.db.getRepository('internalSqlResults').count()).toBe(2);

      const retried = await businessAgent()
        .resource(resource)
        .retry({ filterByTk: resource === 'executions' ? execution.id : workflow.id });
      expect(retried.status, JSON.stringify(retried.body)).toBe(200);
      expect(retried.body.data.executionOrigin).toBeNull();
      const latest = await completed(workflow);
      expect(latest.id).not.toBe(execution.id);
      expect(latest.status).toBe(EXECUTION_STATUS.ERROR);
      expect(await app.db.getRepository('internalSqlResults').count()).toBe(2);
    },
  );

  it.each(['test', 'trigger'])('does not trust forged internal origins through workflows:%s', async (action) => {
    const { workflow } = await configure('collection', true);
    const response = await businessAgent()
      .resource('workflows')
      [action]({
        filterByTk: workflow.id,
        updateData: encodeURIComponent(JSON.stringify({})),
        executionOrigin: 'collection-event',
        trustedWorkflowExecution: true,
        values: { data: { label: 'manual', executionOrigin: 'date-field-schedule' } },
      });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    const execution = await completed(workflow);
    expect(execution.executionOrigin).toBeNull();
    expect(execution.get('authContext')).toMatchObject({ currentRole: ROLE, currentUserId: user.id });
    expect(execution.status).toBe(EXECUTION_STATUS.ERROR);
    expect((await execution.getJobs())[0].result.message).toMatch(/pm\.workflow\.sql/);
    expect(await app.db.getRepository('internalSqlResults').count()).toBe(0);
  });

  it('does not grant the business user permission to enable workflows or author SQL', async () => {
    const { workflow, node } = await configure('collection');
    await workflow.update({ enabled: false });
    const enabled = await businessAgent()
      .resource('workflows')
      .update({ filterByTk: workflow.id, values: { enabled: true } });
    expect(enabled.status).toBe(403);
    expect((await workflow.reload()).enabled).toBe(false);
    const modified = await businessAgent()
      .resource('flow_nodes')
      .update({ filterByTk: node.id, values: { config: { sql: 'SELECT 2' } } });
    expect(modified.status).toBe(403);
    const created = await businessAgent()
      .resource('workflows.nodes', workflow.id)
      .create({ values: { type: 'sql', config: { sql: 'SELECT 2' } } });
    expect(created.status).toBe(403);
  });
});
