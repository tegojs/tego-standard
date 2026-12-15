import { getApp } from '@tachybase/plugin-workflow-test';
import { MockServer } from '@tachybase/test';

import { EXECUTION_STATUS } from '../constants';
import { waitForFastAssertion, waitForWorkflowIdle } from './utils';

describe('workflow async tenant context', () => {
  let app: MockServer;
  let plugin;
  let WorkflowModel;
  let resultModel;

  const collectionName = 'async_tenant_context_results';

  beforeAll(async () => {
    app = await getApp();
    plugin = app.pm.get('workflow');
    WorkflowModel = app.db.getCollection('workflows').model;
    app.db.collection({
      name: collectionName,
      tenancy: 'tenantScoped',
      fields: [
        { name: 'label', type: 'string' },
        { name: 'tenantId', type: 'string' },
      ],
    });
    await app.db.sync();
    resultModel = app.db.getCollection(collectionName).model;
  });

  beforeEach(async () => {
    await waitForWorkflowIdle(app);
    await WorkflowModel.update({ enabled: false }, { where: { enabled: true } });
    await resultModel.destroy({ where: {} });
  });

  afterEach(() => waitForWorkflowIdle(app));
  afterAll(() => app.destroy());

  it('snapshots tenant context when an asynchronous workflow is enqueued', async () => {
    const workflow = await WorkflowModel.create({ enabled: true, type: 'asyncTrigger', sync: false });
    await workflow.createNode({
      type: 'create',
      config: {
        collection: collectionName,
        params: { values: { label: 'queued under tenant A' } },
      },
    });

    const state = {
      currentTenant: { id: 'tenant-a' },
      currentTenantId: 'tenant-a',
      currentTenantDescendantIds: ['tenant-a-child'],
      currentTenancyMode: 'tenantInherited',
      currentLegacyDataTenantIds: ['tenant-a'],
      workflowExcludeLegacyData: true,
    };
    plugin.trigger(workflow, { data: { source: 'test' } }, { context: { state } });

    state.currentTenant.id = 'tenant-b';
    state.currentTenantId = 'tenant-b';
    state.currentTenantDescendantIds[0] = 'tenant-b-child';
    state.currentTenancyMode = 'tenantScoped';
    state.currentLegacyDataTenantIds[0] = 'tenant-b';
    state.workflowExcludeLegacyData = false;

    await waitForFastAssertion(async () => {
      const executions = await workflow.getExecutions();
      expect(executions).toHaveLength(1);
      expect(executions[0].status).toBe(EXECUTION_STATUS.RESOLVED);
    });
    await waitForWorkflowIdle(app);

    const [execution] = await workflow.getExecutions();
    expect(execution.tenantContext).toEqual({
      currentTenant: { id: 'tenant-a' },
      currentTenantId: 'tenant-a',
      currentTenantDescendantIds: ['tenant-a-child'],
      currentTenancyMode: 'tenantInherited',
      currentLegacyDataTenantIds: ['tenant-a'],
      workflowExcludeLegacyData: true,
    });
    expect(execution.tenantId).toBe('tenant-a');

    const [result] = await resultModel.findAll();
    expect(result.get('tenantId')).toBe('tenant-a');
    expect(result.get('label')).toBe('queued under tenant A');
  });
});
