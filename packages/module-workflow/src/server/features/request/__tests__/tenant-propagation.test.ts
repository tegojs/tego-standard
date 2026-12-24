import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { MockServer } from '@tachybase/test';
import { Gateway } from '@tego/server';

import WorkflowPlugin, { EXECUTION_STATUS, getDescendantTenantIds, JOB_STATUS } from '../../..';
import { waitForWorkflowIdle } from '../../../__tests__/utils';
import { createTenantApp } from '../../../../../../module-tenant/src/server/__tests__/utils';
import workflowTestTriggers from '../../../../../../plugin-workflow-test/src/server/triggers';

const HOST = '127.0.0.1';
const COLLECTION_NAME = 'tenantWorkflowHttpAuditRecords';

describe('workflow request tenant propagation over local HTTP', () => {
  let app: MockServer;
  let server: Server;
  let origin: string;
  let restoreGatewayOrigin: (() => void) | undefined;
  let workflowModel;
  let workflowPlugin: WorkflowPlugin;
  let auditUser;
  let shanghaiRecord;
  let zhejiangRecord;
  const capturedTenantHeaders: string[] = [];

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
    workflowPlugin = app.pm.get('workflow') as WorkflowPlugin;
    workflowModel = app.db.getCollection('workflows').model;

    const tenants = app.db.getRepository('tenants');
    await tenants.create({
      values: [
        { id: 'tenant-hq', name: 'tenant-hq', enabled: true },
        { id: 'tenant-shanghai', name: 'tenant-shanghai', parentId: 'tenant-hq', enabled: true },
        { id: 'tenant-zhejiang', name: 'tenant-zhejiang', parentId: 'tenant-hq', enabled: true },
      ],
    });

    auditUser = await app.db.getRepository('users').create({
      values: {
        username: 'tenant-workflow-http-audit',
        roles: ['admin'],
        tenants: ['tenant-hq', 'tenant-shanghai', 'tenant-zhejiang'],
        defaultTenantId: 'tenant-shanghai',
      },
    });

    await app.db.getRepository('collections').create({
      context: {},
      values: {
        name: COLLECTION_NAME,
        tenancy: 'tenantScoped',
        fields: [
          { name: 'title', type: 'string' },
          { name: 'tenantId', type: 'string' },
        ],
      },
    });
    await app.db.sync();
    app.resourcer.options.prefix = '/api';
    app.resourcer.define({ name: COLLECTION_NAME, actions: { get: {} } });

    const records = app.db.getRepository(COLLECTION_NAME);
    shanghaiRecord = await records.create({
      values: { title: 'Shanghai audit record', tenantId: 'tenant-shanghai' },
      hooks: false,
    });
    zhejiangRecord = await records.create({
      values: { title: 'Zhejiang audit record', tenantId: 'tenant-zhejiang' },
      hooks: false,
    });

    const callback = app.callback();
    server = createServer((request, response) => {
      if (request.url?.startsWith(`${app.resourcer.options.prefix}/${COLLECTION_NAME}:get`)) {
        capturedTenantHeaders.push(request.headers['x-tenant-id'] as string);
      }
      callback(request, response);
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, HOST, resolve);
    });

    const address = server.address() as AddressInfo;
    origin = `http://${HOST}:${address.port}`;
    const gateway = Gateway.getInstance();
    const gatewayOrigin = vi.spyOn(gateway, 'runAtLoop', 'get').mockReturnValue(origin);
    restoreGatewayOrigin = () => gatewayOrigin.mockRestore();
  });

  afterAll(async () => {
    await waitForWorkflowIdle(app);
    await workflowModel?.update({ enabled: false }, { where: { enabled: true } });
    restoreGatewayOrigin?.();
    server?.closeAllConnections();
    if (server?.listening) {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
    await app?.destroy();
  });

  it('rejects an explicit tenant conflict before HTTP dispatch', async () => {
    const workflow = await workflowModel.create({ enabled: true, type: 'syncTrigger', sync: true });
    await workflow.createNode({
      type: 'request',
      config: {
        url: origin + '/api/' + COLLECTION_NAME + ':get',
        method: 'GET',
        params: [{ name: 'filterByTk', value: shanghaiRecord.id }],
        headers: [{ name: 'X-Tenant-ID', value: 'tenant-zhejiang' }],
      },
    });
    const state = {
      currentTenantId: 'tenant-shanghai',
      currentRole: 'admin',
      currentUser: auditUser.toJSON(),
    };
    const previous = capturedTenantHeaders.length;
    await workflowPlugin.trigger(workflow, { user: { id: auditUser.id }, state }, { context: { state } });
    await waitForWorkflowIdle(app);
    const [execution] = await workflow.getExecutions();
    const [job] = await execution.getJobs();
    expect(execution.status).toBe(EXECUTION_STATUS.ERROR);
    expect(job.status).toBe(JOB_STATUS.ERROR);
    expect(capturedTenantHeaders).toHaveLength(previous);
  });

  it.each([
    { tenantId: 'tenant-shanghai', sync: true, tenancyMode: 'tenantScoped' },
    { tenantId: 'tenant-zhejiang', sync: true, tenancyMode: 'tenantScoped' },
    { tenantId: 'tenant-shanghai', sync: false, tenancyMode: 'tenantScoped' },
    { tenantId: 'tenant-zhejiang', sync: false, tenancyMode: 'tenantScoped' },
    { tenantId: 'tenant-hq', sync: true, tenancyMode: 'tenantInherited' },
    { tenantId: 'tenant-hq', sync: false, tenancyMode: 'tenantInherited' },
    { tenantId: 'tenant-zhejiang', sync: true, tenancyMode: 'shared' },
    { tenantId: 'tenant-zhejiang', sync: false, tenancyMode: 'shared' },
  ])(
    'keeps the $tenantId boundary for tenancy=$tenancyMode sync=$sync workflow requests',
    async ({ tenantId, sync, tenancyMode }) => {
      app.db.getCollection(COLLECTION_NAME).options.tenancy = tenancyMode;
      const workflow = await workflowModel.create({
        title: `TENANT-AUDIT-20261215 ${tenantId} ${tenancyMode} HTTP ${sync ? 'sync' : 'async'}`,
        enabled: true,
        type: sync ? 'syncTrigger' : 'asyncTrigger',
        sync,
      });
      const ownRecord = tenantId === 'tenant-hq' || tenantId === 'tenant-shanghai' ? shanghaiRecord : zhejiangRecord;
      const foreignRecord = tenantId === 'tenant-shanghai' ? zhejiangRecord : shanghaiRecord;

      const requestNode = await workflow.createNode({
        type: 'request',
        config: {
          url: `${origin}/api/${COLLECTION_NAME}:get`,
          method: 'GET',
          params: [{ name: 'filterByTk', value: '{{$context.data.recordId}}' }],
          headers: [],
          ignoreFail: true,
        },
      });

      const tenant = await app.db.getRepository('tenants').findOne({ filterByTk: tenantId });
      const tenantState = {
        currentTenant: tenant.toJSON(),
        currentTenantId: tenantId,
        currentTenantDescendantIds: await getDescendantTenantIds(app.db.getRepository('tenants'), tenantId),
        currentTenancyMode: tenancyMode,
        currentLegacyDataTenantIds: [],
        workflowExcludeLegacyData: true,
        currentUser: auditUser.toJSON(),
        currentRole: 'admin',
      };
      const previousHeaderCount = capturedTenantHeaders.length;

      const executeLookup = async (recordId: number) => {
        await workflowPlugin.trigger(
          workflow,
          { data: { recordId }, user: { id: auditUser.id }, state: tenantState },
          { context: { state: tenantState } },
        );
        await waitForWorkflowIdle(app, { timeout: 30000 });
        const executions = await workflow.getExecutions({ order: [['id', 'DESC']] });
        const execution = executions.find((item) => item.context.data.recordId === recordId);
        expect(execution).toBeTruthy();
        const [job] = await execution.getJobs({ order: [['id', 'ASC']] });
        expect(execution.tenantId).toBe(tenantId);
        expect(execution.tenantContext.currentTenantId).toBe(tenantId);
        expect(execution.status).toBe(EXECUTION_STATUS.RESOLVED);
        expect(job.nodeId).toBe(requestNode.id);
        expect(job.status).toBe(JOB_STATUS.RESOLVED);
        return job;
      };

      const ownJob = await executeLookup(ownRecord.id);
      expect(ownJob.result.data).toMatchObject({
        id: ownRecord.id,
        title: ownRecord.title,
        tenantId: ownRecord.tenantId,
      });

      const foreignJob = await executeLookup(foreignRecord.id);
      if (tenancyMode === 'tenantScoped') {
        expect(foreignJob.result.data).toBeNull();
      } else {
        expect(foreignJob.result.data).toMatchObject({ tenantId: foreignRecord.tenantId });
      }

      expect(capturedTenantHeaders.slice(previousHeaderCount)).toEqual([tenantId, tenantId]);
      expect(requestNode.config.headers).toEqual([]);
    },
  );
});
