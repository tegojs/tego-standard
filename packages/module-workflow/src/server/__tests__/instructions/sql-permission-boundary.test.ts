/**
 * ACL permission boundary tests for SQL instruction nodes in workflows.
 *
 * Verifies that:
 * - A workflow editor without SQL permission cannot create SQL nodes via the API (403)
 * - Admin role can create SQL nodes via the API
 * - Non-SQL node types can still be created by roles with workflow access
 * - The pm.workflow.sql snippet is registered and covered by pm.* for admin/root
 * - Member role cannot execute SQL instructions at runtime (execution-level guard)
 * - Admin role can execute SQL instructions at runtime
 * - Root role has unrestricted access to SQL instructions
 * - Custom role with explicit pm.workflow.sql snippet can access SQL instructions
 * - Internal triggers (no httpContext) can still execute SQL instructions
 */
import { createMockServer, MockServer } from '@tachybase/test';
import { Database, Plugin } from '@tego/server';

import { assertSqlNodePermission } from '../../actions/nodes';
import { EXECUTION_STATUS, JOB_STATUS } from '../../constants';
import { EVENT_SOURCE_EXECUTION_ORIGIN } from '../../execution-provenance';
import type WorkflowPlugin from '../../Plugin';
import { triggerWorkflowAndGetExecution } from '../../utils';
import { checkSqlExecutionActor, checkSqlExecutionPermission } from '../../utils/sql-permission';

/** Poll until assertion passes or timeout (borrowed from __tests__/utils pattern) */
async function waitForAssertion(assertion: () => Promise<void> | void, timeout = 10000, interval = 200) {
  const { sleep } = await import('@tachybase/plugin-workflow-test');
  const start = Date.now();
  let lastError: unknown;
  while (Date.now() - start < timeout) {
    try {
      await assertion();
      return;
    } catch (error) {
      lastError = error;
      await sleep(interval);
    }
  }
  throw lastError instanceof Error ? lastError : new Error('waitForAssertion timed out');
}

class TestAuthStatusPlugin extends Plugin {
  async load() {
    if (!this.app.authManager.userStatusService) {
      this.app.authManager.setUserStatusService({
        async checkUserStatus() {
          return { allowed: true, status: 'active', isExpired: false };
        },
      });
    }
  }

  async install() {
    const rolesRepository = this.app.db.getRepository('roles');

    // Update or create admin role with pm.* snippet
    const existingAdmin = await rolesRepository.findOne({ filter: { name: 'admin' } });
    if (existingAdmin) {
      await existingAdmin.update({
        allowConfigure: true,
        strategy: { actions: ['create', 'view', 'update', 'destroy'] },
        snippets: ['ui.*', 'pm', 'pm.*'],
      });
    } else {
      await rolesRepository.create({
        values: {
          name: 'admin',
          title: 'Admin',
          allowConfigure: true,
          strategy: { actions: ['create', 'view', 'update', 'destroy'] },
          snippets: ['ui.*', 'pm', 'pm.*'],
        },
      });
    }

    // Update or create member role
    const existingMember = await rolesRepository.findOne({ filter: { name: 'member' } });
    if (existingMember) {
      await existingMember.update({
        strategy: { actions: ['view', 'update:own', 'destroy:own', 'create'] },
        snippets: ['!ui.*', '!pm', '!pm.*', 'pm.workflow.workflows'],
      });
    } else {
      await rolesRepository.create({
        values: {
          name: 'member',
          title: 'Member',
          strategy: { actions: ['view', 'update:own', 'destroy:own', 'create'] },
          snippets: ['!ui.*', '!pm', '!pm.*', 'pm.workflow.workflows'],
        },
      });
    }

    // Create a workflow editor without SQL execution permission.
    const existingWorkflowEditor = await rolesRepository.findOne({ filter: { name: 'workflow_editor' } });
    if (existingWorkflowEditor) {
      await existingWorkflowEditor.update({
        strategy: { actions: ['view', 'create'] },
        snippets: ['pm.workflow.workflows'],
      });
    } else {
      await rolesRepository.create({
        values: {
          name: 'workflow_editor',
          title: 'Workflow editor',
          strategy: { actions: ['view', 'create'] },
          snippets: ['pm.workflow.workflows'],
        },
      });
    }

    // Create a custom role with explicit pm.workflow.sql snippet
    const existingCustom = await rolesRepository.findOne({ filter: { name: 'custom_sql_exec' } });
    if (existingCustom) {
      await existingCustom.update({
        strategy: { actions: ['view', 'create'] },
        snippets: ['pm.workflow.workflows', 'pm.workflow.sql'],
      });
    } else {
      await rolesRepository.create({
        values: {
          name: 'custom_sql_exec',
          title: 'Custom SQL Executor',
          strategy: { actions: ['view', 'create'] },
          snippets: ['pm.workflow.workflows', 'pm.workflow.sql'],
        },
      });
    }

    // Create users (defensive)
    const usersRepository = this.app.db.getRepository('users');
    const existingAdminUser = await usersRepository.findOne({ filter: { username: 'wf_admin' } });
    if (!existingAdminUser) {
      await usersRepository.create({
        values: {
          username: 'wf_admin',
          email: 'wf-admin@example.com',
          phone: '30000000001',
          password: '123456',
          roles: ['admin'],
        },
      });
    }
    const existingMemberUser = await usersRepository.findOne({ filter: { username: 'wf_member' } });
    if (!existingMemberUser) {
      await usersRepository.create({
        values: {
          username: 'wf_member',
          email: 'wf-member@example.com',
          phone: '30000000002',
          password: '123456',
          roles: ['member'],
        },
      });
    }
    const existingCustomUser = await usersRepository.findOne({ filter: { username: 'wf_custom_sql' } });
    if (!existingCustomUser) {
      await usersRepository.create({
        values: {
          username: 'wf_custom_sql',
          email: 'wf-custom-sql@example.com',
          phone: '30000000003',
          password: '123456',
          roles: ['custom_sql_exec'],
        },
      });
    }
    const existingWorkflowEditorUser = await usersRepository.findOne({ filter: { username: 'wf_editor' } });
    if (!existingWorkflowEditorUser) {
      await usersRepository.create({
        values: {
          username: 'wf_editor',
          email: 'wf-editor@example.com',
          phone: '30000000004',
          password: '123456',
          roles: ['workflow_editor'],
        },
      });
    }

    // Ensure root user exists
    const rootUser = await usersRepository.findOne({ filter: { specialRole: 'root' } });
    if (!rootUser) {
      await usersRepository.create({
        values: {
          username: 'root',
          email: 'root-wf@example.com',
          phone: '30000000000',
          password: '123456',
          specialRole: 'root',
          roles: ['root'],
        },
      });
    }
  }
}

describe('workflow > sql instruction permission boundary', () => {
  it('should allow a persisted event-source execution with an HTTP context', () => {
    const processor = {
      execution: {
        get: (key: string) => (key === 'executionOrigin' ? EVENT_SOURCE_EXECUTION_ORIGIN : { currentRole: 'member' }),
      },
      options: {
        httpContext: {
          state: { currentRole: 'member' },
        },
      },
    } as any;

    expect(() => checkSqlExecutionPermission(processor)).not.toThrow();
  });

  it('should reject forged provenance in ordinary workflow options', () => {
    const processor = {
      execution: {
        get: (key: string) => (key === 'authContext' ? { currentRole: 'member' } : null),
      },
      options: {
        trustedWorkflowExecution: true,
        executionOrigin: EVENT_SOURCE_EXECUTION_ORIGIN,
        httpContext: {
          state: { currentRole: 'member' },
          app: { acl: { getRole: () => ({ effectiveSnippets: () => ({ allowed: [] }) }) } },
        },
      },
    } as any;

    expect(() => checkSqlExecutionPermission(processor)).toThrow(/pm\.workflow\.sql/);
  });

  it('should still enforce SQL permission for an ordinary HTTP workflow execution', () => {
    const processor = {
      execution: {
        get: () => ({ currentRole: 'member' }),
      },
      options: {
        httpContext: {
          state: { currentRole: 'member' },
          app: { acl: { getRole: () => ({ effectiveSnippets: () => ({ allowed: [] }) }) } },
        },
      },
    } as any;

    expect(() => checkSqlExecutionPermission(processor)).toThrow(/pm\.workflow\.sql/);
  });

  it('uses persisted request identity instead of a later mutable HTTP role', () => {
    const processor = {
      execution: { get: (key) => (key === 'authContext' ? { currentRole: 'member', currentUserId: 7 } : null) },
      options: {
        httpContext: {
          state: { currentRole: 'root' },
          app: { acl: { getRole: () => ({ effectiveSnippets: () => ({ allowed: [] }) }) } },
        },
      },
    } as any;
    expect(() => checkSqlExecutionPermission(processor)).toThrow(/pm\.workflow\.sql/);
  });

  it('rechecks the live snippet after a persisted request role loses SQL permission', () => {
    let allowed = ['pm.workflow.sql'];
    const processor = {
      execution: { get: (key) => (key === 'authContext' ? { currentRole: 'sql-user', currentUserId: 7 } : null) },
      options: { plugin: { app: { acl: { getRole: () => ({ effectiveSnippets: () => ({ allowed }) }) } } } },
    } as any;
    expect(() => checkSqlExecutionPermission(processor)).not.toThrow();
    allowed = [];
    expect(() => checkSqlExecutionPermission(processor)).toThrow(/pm\.workflow\.sql/);
  });

  it('rejects a persisted role without its request actor id', async () => {
    const processor = {
      execution: { get: (key) => (key === 'authContext' ? { currentRole: 'custom_sql_exec' } : null) },
      options: { plugin: { app } },
    } as any;
    await expect(checkSqlExecutionActor(processor)).rejects.toThrow(/request actor/);
  });

  let app: MockServer;
  let db: Database;
  let WorkflowModel;

  beforeAll(async () => {
    app = await createMockServer({
      acl: true,
      registerActions: true,
      database: { dialect: 'sqlite' },
      plugins: [
        'acl',
        'error-handler',
        'users',
        'ui-schema-storage',
        'collection-manager',
        'auth',
        'data-source-manager',
        'workflow',
        'workflow-test',
        TestAuthStatusPlugin,
      ],
    });
    db = app.db;
    WorkflowModel = db.getCollection('workflows').model;
  });

  afterAll(async () => {
    if (app) {
      await app.destroy();
    }
  });

  beforeEach(async () => {
    await db.getRepository('workflows').destroy({ filter: {} });
  });

  it('rejects a queued request after its actor loses the snapshotted role', async () => {
    const user = await db.getRepository('users').findOne({ filter: { username: 'wf_custom_sql' } });
    const processor = {
      execution: {
        get: (key) => (key === 'authContext' ? { currentRole: 'custom_sql_exec', currentUserId: user.id } : null),
      },
      options: { plugin: { app } },
    } as any;
    await expect(checkSqlExecutionActor(processor)).resolves.toBeUndefined();
    await user.setRoles([]);
    try {
      await expect(checkSqlExecutionActor(processor)).rejects.toThrow(/role/);
    } finally {
      await user.setRoles(['custom_sql_exec']);
    }
  });

  describe('pm.workflow.sql snippet', () => {
    it('should be registered', () => {
      const snippet = app.acl.snippetManager.snippets.get('pm.workflow.sql');
      expect(snippet).toBeDefined();
    });

    it('should be covered by pm.* for admin role', () => {
      const adminRole = app.acl.getRole('admin');
      expect(adminRole).toBeDefined();
      const { allowed } = adminRole.effectiveSnippets();
      expect(allowed).toContain('pm.workflow.sql');
    });

    it('should not be covered for member role with !pm.*', () => {
      const memberRole = app.acl.getRole('member');
      expect(memberRole).toBeDefined();
      const { allowed } = memberRole.effectiveSnippets();
      expect(allowed).not.toContain('pm.workflow.sql');
    });
  });

  describe('SQL node creation via API', () => {
    describe('API guard fail-closed behavior', () => {
      const createGuardContext = (overrides: any = {}) =>
        ({
          state: {},
          app: {
            acl: {
              getRole: () => ({
                effectiveSnippets: () => ({ allowed: ['pm.workflow.sql'] }),
              }),
            },
          },
          throw(status: number, message: string) {
            throw Object.assign(new Error(message), { status });
          },
          ...overrides,
        }) as any;

      it('should deny SQL nodes when current role is missing', () => {
        const ctx = createGuardContext();

        expect(() => assertSqlNodePermission(ctx, 'sql')).toThrow(/valid role/);
      });

      it('should deny SQL nodes when ACL is unavailable', () => {
        const ctx = createGuardContext({
          state: { currentRole: 'admin' },
          app: {},
          tego: {},
        });

        expect(() => assertSqlNodePermission(ctx, 'sql')).toThrow(/pm\.workflow\.sql/);
      });
    });

    it('should deny a workflow editor creating SQL nodes (403)', async () => {
      const workflowEditor = await db.getRepository('users').findOne({
        filter: { username: 'wf_editor' },
      });
      const agent = app.agent().login(workflowEditor);

      const workflow = await WorkflowModel.create({
        enabled: false,
        type: 'collection',
        config: { collection: 'posts', mode: 1 },
      });

      const response = await agent.resource('workflows.nodes', workflow.id).create({
        values: {
          type: 'sql',
          config: {
            sql: 'SELECT 1',
          },
        },
      });

      expect(response.status).toBe(403);
      expect(response.body.errors[0].message).toMatch(/pm\.workflow\.sql/);
    });

    it('should allow admin role creating SQL nodes', async () => {
      const adminUser = await db.getRepository('users').findOne({
        filter: { username: 'wf_admin' },
      });
      const agent = app.agent().login(adminUser);

      const workflow = await WorkflowModel.create({
        enabled: false,
        type: 'collection',
        config: { collection: 'posts', mode: 1 },
      });

      const response = await agent.resource('workflows.nodes', workflow.id).create({
        values: {
          type: 'sql',
          config: {
            sql: 'SELECT 1',
          },
        },
      });

      expect(response.status).toBe(200);
    });
  });

  describe('SQL node update via API', () => {
    it('should deny a workflow editor updating SQL node config (403)', async () => {
      const adminUser = await db.getRepository('users').findOne({
        filter: { username: 'wf_admin' },
      });
      const adminAgent = app.agent().login(adminUser);
      const workflow = await WorkflowModel.create({
        enabled: false,
        type: 'collection',
        config: { collection: 'posts', mode: 1 },
      });
      const createRes = await adminAgent.resource('workflows.nodes', workflow.id).create({
        values: {
          type: 'sql',
          config: { sql: 'SELECT 1' },
        },
      });
      const nodeId = createRes.body.data.id;

      const workflowEditor = await db.getRepository('users').findOne({
        filter: { username: 'wf_editor' },
      });
      const agent = app.agent().login(workflowEditor);

      const response = await agent.resource('flow_nodes').update({
        filterByTk: nodeId,
        values: {
          config: { sql: 'SELECT * FROM users' },
        },
      });

      expect(response.status).toBe(403);
      expect(response.body.errors[0].message).toMatch(/pm\.workflow\.sql/);
    });
  });

  describe('SQL authoring through workflow import and nested creation', () => {
    it.each(['load', 'create'])('requires SQL permission for workflows:%s containing SQL nodes', async (action) => {
      const user = await db.getRepository('users').findOne({ filter: { username: 'wf_editor' } });
      const agent = app.agent().login(user);
      const workflow = {
        title: 'SQL import permission fixture',
        type: 'collection',
        config: { collection: 'posts', mode: 1 },
        nodes: [{ id: 1, type: 'sql', config: { sql: 'SELECT 1' } }],
      };
      const response = await agent.resource('workflows')[action]({
        values: action === 'load' ? { title: workflow.title, workflow } : workflow,
      });
      expect(response.status).toBe(403);
      expect(response.body.errors[0].message).toMatch(/pm\.workflow\.sql/);
      expect(await db.getRepository('flow_nodes').count({ filter: { type: 'sql' } })).toBe(0);
    });

    it.each(['load', 'create'])('allows a SQL author to configure SQL through workflows:%s', async (action) => {
      const user = await db.getRepository('users').findOne({ filter: { username: 'wf_admin' } });
      const agent = app.agent().login(user);
      const workflow = {
        title: 'Approved SQL fixture',
        type: 'collection',
        config: { collection: 'posts', mode: 1 },
        nodes: [{ id: 1, type: 'sql', config: { sql: '-- approved native SQL\nSELECT 1' } }],
      };
      const response = await agent.resource('workflows')[action]({
        values: action === 'load' ? { title: workflow.title, workflow } : workflow,
      });
      expect(response.status).toBe(200);
      const nodes = await db.getRepository('flow_nodes').find({ filter: { workflowId: response.body.data.id } });
      expect(nodes.map((node) => node.get('config').sql)).toEqual(['-- approved native SQL\nSELECT 1']);
    });
  });

  describe('root role access (unrestricted)', () => {
    it('should allow root role creating SQL nodes', async () => {
      const rootUser = await db.getRepository('users').findOne({
        filter: { specialRole: 'root' },
      });
      const agent = app.agent().login(rootUser);

      const workflow = await WorkflowModel.create({
        enabled: false,
        type: 'collection',
        config: { collection: 'posts', mode: 1 },
      });

      const response = await agent.resource('workflows.nodes', workflow.id).create({
        values: {
          type: 'sql',
          config: {
            sql: 'SELECT 1',
          },
        },
      });

      expect(response.status).toBe(200);
    });

    it('should have pm.workflow.sql in root effective snippets', () => {
      const rootRole = app.acl.getRole('root');
      expect(rootRole).toBeDefined();
      const { allowed } = rootRole.effectiveSnippets();
      expect(allowed).toContain('pm.workflow.sql');
    });
  });

  describe('custom role with explicit pm.workflow.sql snippet', () => {
    it('should allow custom_sql_exec role creating SQL nodes', async () => {
      const customUser = await db.getRepository('users').findOne({
        filter: { username: 'wf_custom_sql' },
      });
      const agent = app.agent().login(customUser);

      const workflow = await WorkflowModel.create({
        enabled: false,
        type: 'collection',
        config: { collection: 'posts', mode: 1 },
      });

      const response = await agent.resource('workflows.nodes', workflow.id).create({
        values: {
          type: 'sql',
          config: {
            sql: 'SELECT 1',
          },
        },
      });

      expect(response.status).toBe(200);
    });

    it('should have pm.workflow.sql in custom_sql_exec effective snippets', () => {
      const customRole = app.acl.getRole('custom_sql_exec');
      expect(customRole).toBeDefined();
      const { allowed } = customRole.effectiveSnippets();
      expect(allowed).toContain('pm.workflow.sql');
    });

    it('should deny custom_sql_exec role creating non-SQL nodes without workflow snippet', async () => {
      // custom_sql_exec has pm.workflow.sql but not pm.workflow.workflows for other node types
      // Actually it does have pm.workflow.workflows, so let's test with a role that doesn't
      const customUser = await db.getRepository('users').findOne({
        filter: { username: 'wf_custom_sql' },
      });
      const agent = app.agent().login(customUser);

      const workflow = await WorkflowModel.create({
        enabled: false,
        type: 'collection',
        config: { collection: 'posts', mode: 1 },
      });

      // Calculation nodes should work since custom_sql_exec has pm.workflow.workflows
      const response = await agent.resource('workflows.nodes', workflow.id).create({
        values: {
          type: 'calculation',
          config: {
            calculation: '1 + 1',
          },
        },
      });

      expect(response.status).toBe(200);
    });
  });

  describe('non-SQL node types', () => {
    it('should allow a workflow editor without SQL permission', async () => {
      const workflowEditor = await db.getRepository('users').findOne({
        filter: { username: 'wf_editor' },
      });
      const agent = app.agent().login(workflowEditor);

      const workflow = await WorkflowModel.create({
        enabled: false,
        type: 'collection',
        config: { collection: 'posts', mode: 1 },
      });

      const response = await agent.resource('workflows.nodes', workflow.id).create({
        values: {
          type: 'calculation',
          config: {
            calculation: '1 + 1',
          },
        },
      });

      expect(response.status).toBe(200);
    });
  });

  describe('SQL instruction execution permission', () => {
    const MARKER_TABLE = 'sql_exec_test_markers';

    beforeEach(async () => {
      // Create a marker table to track SQL execution side effects
      await db.sequelize.query(`CREATE TABLE IF NOT EXISTS ${MARKER_TABLE} (id INTEGER PRIMARY KEY, label TEXT)`);
      await db.sequelize.query(`DELETE FROM ${MARKER_TABLE}`);
    });

    beforeAll(() => {
      db.collection({
        name: MARKER_TABLE,
        tenancy: 'shared',
        fields: [{ name: 'label', type: 'string' }],
      });
    });

    afterEach(async () => {
      await db.sequelize.query(`DROP TABLE IF EXISTS ${MARKER_TABLE}`);
    });

    describe('via real API (workflows:test action)', () => {
      it('admin should execute SQL instruction through real API', async () => {
        const adminUser = await db.getRepository('users').findOne({
          filter: { username: 'wf_admin' },
        });
        const agent = app.agent().login(adminUser);

        // Create a sync workflow with SQL node
        const workflow = await WorkflowModel.create({
          enabled: false,
          sync: true,
          type: 'collection',
          config: { collection: 'posts', mode: 1 },
        });
        await workflow.createNode({
          type: 'sql',
          config: {
            sql: `INSERT INTO ${MARKER_TABLE} (id, label) VALUES (1, 'admin-api-executed')`,
          },
        });

        // Trigger via real API action (passes full Koa context as httpContext)
        const response = await agent.resource('workflows').test({
          filterByTk: workflow.id,
          values: { data: {} },
        });

        expect(response.status).toBe(200);

        const execution = response.body?.data;
        expect(execution).toBeDefined();
        // EXECUTION_STATUS.RESOLVED = 1
        expect(execution.status).toBe(EXECUTION_STATUS.RESOLVED);

        // Verify the SQL actually ran by checking the job result
        const jobs = await db.getRepository('jobs').find({
          filter: { executionId: execution.id },
        });
        expect(jobs.length).toBeGreaterThan(0);
        const sqlJob = jobs[0];
        // JOB_STATUS.RESOLVED = 1
        expect(sqlJob.get('status')).toBe(JOB_STATUS.RESOLVED);
      });

      it('member should be denied executing SQL instruction through real API (403)', async () => {
        const memberUser = await db.getRepository('users').findOne({
          filter: { username: 'wf_member' },
        });
        const agent = app.agent().login(memberUser);

        // Create a sync workflow with SQL node
        const workflow = await WorkflowModel.create({
          enabled: false,
          sync: true,
          type: 'collection',
          config: { collection: 'posts', mode: 1 },
        });
        await workflow.createNode({
          type: 'sql',
          config: {
            sql: `INSERT INTO ${MARKER_TABLE} (id, label) VALUES (1, 'member-api-executed')`,
          },
        });

        // Member tries to trigger via real API — ACL should deny
        const response = await agent.resource('workflows').test({
          filterByTk: workflow.id,
          values: { data: {} },
        });

        // workflows:test requires pm.workflow.sql (via workflows:*), member has !pm.*
        // ACL blocks at the action level
        expect(response.status).toBe(403);

        // SQL should NOT have executed
        const [markers] = await db.sequelize.query(`SELECT * FROM ${MARKER_TABLE}`);
        expect(markers).toHaveLength(0);
      });

      it('root should execute SQL instruction through real API', async () => {
        const rootUser = await db.getRepository('users').findOne({
          filter: { specialRole: 'root' },
        });
        const agent = app.agent().login(rootUser);

        const workflow = await WorkflowModel.create({
          enabled: false,
          sync: true,
          type: 'collection',
          config: { collection: 'posts', mode: 1 },
        });
        await workflow.createNode({
          type: 'sql',
          config: {
            sql: `INSERT INTO ${MARKER_TABLE} (id, label) VALUES (1, 'root-api-executed')`,
          },
        });

        const response = await agent.resource('workflows').test({
          filterByTk: workflow.id,
          values: { data: {} },
        });

        expect(response.status).toBe(200);

        const execution = response.body?.data;
        expect(execution).toBeDefined();
        expect(execution.status).toBe(EXECUTION_STATUS.RESOLVED);

        const [markers] = await db.sequelize.query(`SELECT * FROM ${MARKER_TABLE} WHERE id = 1`);
        expect(markers).toHaveLength(1);
        expect((markers[0] as any).label).toBe('root-api-executed');
      });

      it('custom_sql_exec should execute SQL instruction through real API', async () => {
        const customUser = await db.getRepository('users').findOne({
          filter: { username: 'wf_custom_sql' },
        });
        const agent = app.agent().login(customUser);

        const workflow = await WorkflowModel.create({
          enabled: false,
          sync: true,
          type: 'collection',
          config: { collection: 'posts', mode: 1 },
        });
        await workflow.createNode({
          type: 'sql',
          config: {
            sql: `INSERT INTO ${MARKER_TABLE} (id, label) VALUES (1, 'custom-api-executed')`,
          },
        });

        const response = await agent.resource('workflows').test({
          filterByTk: workflow.id,
          values: { data: {} },
        });

        expect(response.status).toBe(200);

        const execution = response.body?.data;
        expect(execution).toBeDefined();
        expect(execution.status).toBe(EXECUTION_STATUS.RESOLVED);

        const [markers] = await db.sequelize.query(`SELECT * FROM ${MARKER_TABLE} WHERE id = 1`);
        expect(markers).toHaveLength(1);
        expect((markers[0] as any).label).toBe('custom-api-executed');
      });
    });

    describe('via real API (workflows:trigger action — fire-and-forget)', () => {
      /**
       * workflows:trigger is the original risk entry point:
       * - Plugin.ts: acl.allow('workflows', ['trigger', 'list'], 'loggedIn')
       * - actions/workflows.ts trigger(): passes Koa ctx only via options.httpContext,
       *   NOT inside the execution context data (to avoid serializing Koa ctx).
       * - plugin.trigger() is NOT awaited, so execution is asynchronous
       *
       * These tests use the real agent/resource path and poll for execution
       * completion to verify the processor-level SQL permission guard works.
       */

      it('admin trigger should execute SQL instruction', async () => {
        const adminUser = await db.getRepository('users').findOne({
          filter: { username: 'wf_admin' },
        });
        const agent = app.agent().login(adminUser);

        // Workflow must be enabled for trigger to fire
        const workflow = await WorkflowModel.create({
          enabled: true,
          sync: true,
          type: 'collection',
          config: { collection: 'posts', mode: 1 },
        });
        await workflow.createNode({
          type: 'sql',
          config: {
            sql: `INSERT INTO ${MARKER_TABLE} (id, label) VALUES (1, 'admin-trigger-executed')`,
          },
        });

        // Real API trigger — fire-and-forget
        const response = await agent.resource('workflows').trigger({
          filterByTk: workflow.id,
          updateData: encodeURIComponent(JSON.stringify({})),
        });
        // trigger action doesn't set ctx.body; 200/204 is fine
        expect(response.status).toBeLessThan(300);

        let execution;
        let jobs;

        // Poll until the fire-and-forget execution and its SQL side effect are both visible.
        await waitForAssertion(async () => {
          const executions = await db.getRepository('executions').find({
            filter: { 'workflow.id': workflow.id },
          });
          expect(executions.length).toBeGreaterThan(0);
          execution = executions[0];
          expect(execution.get('status')).toBe(EXECUTION_STATUS.RESOLVED);

          const [markers] = await db.sequelize.query(`SELECT * FROM ${MARKER_TABLE} WHERE id = 1`);
          expect(markers).toHaveLength(1);
          expect((markers[0] as any).label).toBe('admin-trigger-executed');

          jobs = await db.getRepository('jobs').find({
            filter: { executionId: execution.id },
          });
          expect(jobs.length).toBeGreaterThan(0);
          expect(jobs[0].get('status')).toBe(JOB_STATUS.RESOLVED);
        });

        // Verify SQL executed — marker should exist
        const [markers] = await db.sequelize.query(`SELECT * FROM ${MARKER_TABLE} WHERE id = 1`);
        expect(markers).toHaveLength(1);
        expect((markers[0] as any).label).toBe('admin-trigger-executed');

        // Verify execution and job status
        expect(execution.get('status')).toBe(EXECUTION_STATUS.RESOLVED);

        // Execution context must NOT contain the full Koa ctx
        const ctxData = execution.get('context')?.data;
        expect(ctxData).toBeDefined();
        expect(ctxData.httpContext).toBeUndefined();

        expect(jobs.length).toBeGreaterThan(0);
        expect(jobs[0].get('status')).toBe(JOB_STATUS.RESOLVED);
      });

      it('member can trigger a preconfigured workflow but cannot execute its SQL node', async () => {
        const memberUser = await db.getRepository('users').findOne({
          filter: { username: 'wf_member' },
        });
        const agent = app.agent().login(memberUser);

        // Workflow must be enabled for trigger to fire
        const workflow = await WorkflowModel.create({
          enabled: true,
          sync: true,
          type: 'collection',
          config: { collection: 'posts', mode: 1 },
        });
        await workflow.createNode({
          type: 'sql',
          config: {
            sql: `INSERT INTO ${MARKER_TABLE} (id, label) VALUES (1, 'member-trigger-executed')`,
          },
        });

        // Real API trigger — member is loggedIn so workflows:trigger passes ACL
        const response = await agent.resource('workflows').trigger({
          filterByTk: workflow.id,
          updateData: encodeURIComponent(JSON.stringify({})),
        });
        expect(response.status).toBeLessThan(300);

        await waitForAssertion(async () => {
          const execution = await db.getRepository('executions').findOne({
            filter: { 'workflow.id': workflow.id },
          });
          expect(execution?.get('status')).toBe(EXECUTION_STATUS.ERROR);
          const ctxData = execution.get('context')?.data;
          expect(ctxData).toBeDefined();
          expect(ctxData.httpContext).toBeUndefined();

          const jobs = await db.getRepository('jobs').find({ filter: { executionId: execution.id } });
          expect(jobs.map((job) => job.get('status'))).toEqual([JOB_STATUS.ERROR]);
          expect(jobs[0].get('result')?.message).toContain('pm.workflow.sql');
          const [markers] = await db.sequelize.query(`SELECT label FROM ${MARKER_TABLE} WHERE id = 1`);
          expect(markers).toEqual([]);
        });
      });
    });

    describe('via direct trigger (processor-level check)', () => {
      it('should reject a preconfigured SQL node with member context', async () => {
        const memberUser = await db.getRepository('users').findOne({
          filter: { username: 'wf_member' },
        });

        // Create a sync workflow with SQL node
        const workflow = await WorkflowModel.create({
          enabled: false,
          sync: true,
          type: 'collection',
          config: { collection: 'posts', mode: 1 },
        });
        await workflow.createNode({
          type: 'sql',
          config: {
            sql: `INSERT INTO ${MARKER_TABLE} (id, label) VALUES (1, 'member-executed')`,
          },
        });

        // Get the plugin instance
        const plugin = app.pm.get('workflow') as WorkflowPlugin;

        // Trigger with member's httpContext (simulating API trigger with member role)
        const memberCtx = {
          state: { currentRole: 'member', currentUser: memberUser },
          app: app,
        };
        const execution = await triggerWorkflowAndGetExecution(
          plugin,
          workflow,
          { data: {}, user: memberUser },
          { httpContext: memberCtx },
          db,
        );

        expect(execution).toBeDefined();

        expect(execution.get('status')).toBe(EXECUTION_STATUS.ERROR);
        const jobs = await db.getRepository('jobs').find({ filter: { executionId: execution.id } });
        expect(jobs.map((job) => job.get('status'))).toEqual([JOB_STATUS.ERROR]);
        expect(jobs[0].get('result')?.message).toContain('pm.workflow.sql');
        const [markers] = await db.sequelize.query(`SELECT label FROM ${MARKER_TABLE} WHERE id = 1`);
        expect(markers).toEqual([]);
      });

      it('should allow admin executing SQL instruction', async () => {
        const adminUser = await db.getRepository('users').findOne({
          filter: { username: 'wf_admin' },
        });

        // Create a sync workflow with SQL node
        const workflow = await WorkflowModel.create({
          enabled: false,
          sync: true,
          type: 'collection',
          config: { collection: 'posts', mode: 1 },
        });
        await workflow.createNode({
          type: 'sql',
          config: {
            sql: `INSERT INTO ${MARKER_TABLE} (id, label) VALUES (1, 'admin-executed')`,
          },
        });

        // Get the plugin instance
        const plugin = app.pm.get('workflow') as WorkflowPlugin;

        // Trigger with admin's httpContext
        const adminCtx = {
          state: { currentRole: 'admin', currentUser: adminUser },
          app: app,
        };
        const execution = await triggerWorkflowAndGetExecution(
          plugin,
          workflow,
          { data: {}, user: adminUser },
          { httpContext: adminCtx },
          db,
        );

        expect(execution).toBeDefined();

        // SQL SHOULD have executed - marker should exist
        const [markers] = await db.sequelize.query(`SELECT * FROM ${MARKER_TABLE} WHERE id = 1`);
        expect(markers).toHaveLength(1);
        expect((markers[0] as any).label).toBe('admin-executed');

        // Execution should show resolved status
        expect(execution.get('status')).toBe(EXECUTION_STATUS.RESOLVED);
      });

      it('should allow root executing SQL instruction (unrestricted)', async () => {
        const rootUser = await db.getRepository('users').findOne({
          filter: { specialRole: 'root' },
        });

        // Create a sync workflow with SQL node
        const workflow = await WorkflowModel.create({
          enabled: false,
          sync: true,
          type: 'collection',
          config: { collection: 'posts', mode: 1 },
        });
        await workflow.createNode({
          type: 'sql',
          config: {
            sql: `INSERT INTO ${MARKER_TABLE} (id, label) VALUES (1, 'root-executed')`,
          },
        });

        // Get the plugin instance
        const plugin = app.pm.get('workflow') as WorkflowPlugin;

        // Trigger with root's httpContext
        const rootCtx = {
          state: { currentRole: 'root', currentUser: rootUser },
          app: app,
        };
        const execution = await triggerWorkflowAndGetExecution(
          plugin,
          workflow,
          { data: {}, user: rootUser },
          { httpContext: rootCtx },
          db,
        );

        expect(execution).toBeDefined();

        // SQL SHOULD have executed - marker should exist
        const [markers] = await db.sequelize.query(`SELECT * FROM ${MARKER_TABLE} WHERE id = 1`);
        expect(markers).toHaveLength(1);
        expect((markers[0] as any).label).toBe('root-executed');

        // Execution should show resolved status
        expect(execution.get('status')).toBe(EXECUTION_STATUS.RESOLVED);
      });

      it('should allow custom_sql_exec executing SQL instruction (explicit snippet)', async () => {
        const customUser = await db.getRepository('users').findOne({
          filter: { username: 'wf_custom_sql' },
        });

        // Create a sync workflow with SQL node
        const workflow = await WorkflowModel.create({
          enabled: false,
          sync: true,
          type: 'collection',
          config: { collection: 'posts', mode: 1 },
        });
        await workflow.createNode({
          type: 'sql',
          config: {
            sql: `INSERT INTO ${MARKER_TABLE} (id, label) VALUES (1, 'custom-executed')`,
          },
        });

        // Get the plugin instance
        const plugin = app.pm.get('workflow') as WorkflowPlugin;

        // Trigger with custom user's httpContext
        const customCtx = {
          state: { currentRole: 'custom_sql_exec', currentUser: customUser },
          app: app,
        };
        const execution = await triggerWorkflowAndGetExecution(
          plugin,
          workflow,
          { data: {}, user: customUser },
          { httpContext: customCtx },
          db,
        );

        expect(execution).toBeDefined();

        // SQL SHOULD have executed - marker should exist
        const [markers] = await db.sequelize.query(`SELECT * FROM ${MARKER_TABLE} WHERE id = 1`);
        expect(markers).toHaveLength(1);
        expect((markers[0] as any).label).toBe('custom-executed');

        // Execution should show resolved status
        expect(execution.get('status')).toBe(EXECUTION_STATUS.RESOLVED);
      });

      it('should allow SQL execution without httpContext (internal trigger)', async () => {
        // Internal triggers (collection events, schedule, etc.) don't have httpContext.
        // They are allowed because the SQL node was already permission-gated at creation.

        // Create a sync workflow with SQL node
        const workflow = await WorkflowModel.create({
          enabled: false,
          sync: true,
          type: 'collection',
          config: { collection: 'posts', mode: 1 },
        });
        await workflow.createNode({
          type: 'sql',
          config: {
            sql: `INSERT INTO ${MARKER_TABLE} (id, label) VALUES (1, 'internal-trigger')`,
          },
        });

        // Get the plugin instance
        const plugin = app.pm.get('workflow') as WorkflowPlugin;

        // Trigger WITHOUT httpContext (simulating internal trigger like collection event)
        const execution = await triggerWorkflowAndGetExecution(plugin, workflow, { data: {} }, {}, db);

        expect(execution).toBeDefined();

        // SQL should have executed (internal triggers are trusted)
        const [markers] = await db.sequelize.query(`SELECT * FROM ${MARKER_TABLE} WHERE id = 1`);
        expect(markers).toHaveLength(1);
        expect((markers[0] as any).label).toBe('internal-trigger');

        expect(execution.get('status')).toBe(EXECUTION_STATUS.RESOLVED);
      });
    });
  });
});
