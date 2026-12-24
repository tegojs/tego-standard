import { EXECUTION_STATUS, PluginWorkflow } from '@tachybase/module-workflow';

import { describe, expect, it, vi } from 'vitest';

import { StaticScheduleTrigger } from '../service/StaticScheduleTrigger';

function model(values: Record<string, any>) {
  return {
    ...values,
    get: (key: string) => values[key],
    toJSON: () => ({ ...values }),
  };
}

describe('cron static schedule tenant context', () => {
  it.each([
    { ready: true, sync: false, status: undefined, successful: true },
    { ready: false, sync: false, status: undefined, successful: false },
    { ready: true, sync: true, status: EXECUTION_STATUS.RESOLVED, successful: true },
    { ready: true, sync: true, status: EXECUTION_STATUS.ERROR, successful: false },
    { ready: true, sync: true, status: undefined, successful: false },
  ])(
    'counts accepted triggers with ready=$ready sync=$sync status=$status',
    async ({ ready, sync, status, successful }) => {
      const workflow = { id: 1, key: 'test-workflow', getNodes: vi.fn().mockResolvedValue([]) };
      const cronJob = model({ id: 3, workflowKey: workflow.key, enabled: true });
      Object.assign(cronJob, { increment: vi.fn(), update: vi.fn() });
      const plugin = Object.assign(Object.create(PluginWorkflow.prototype), {
        ready,
        events: [],
        eventsCount: 0,
        getLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn() }),
        isWorkflowSync: () => sync,
        triggerSync: vi.fn().mockResolvedValue(status === undefined ? null : { execution: { status } }),
        prepare: vi.fn(),
      });
      const service = new StaticScheduleTrigger();
      Object.assign(service, {
        app: { pm: { get: () => plugin } },
        db: {
          getRepository: (name) =>
            ({
              cronJobs: { findOne: vi.fn().mockResolvedValue(cronJob) },
              workflows: { findOne: vi.fn().mockResolvedValue(workflow) },
            })[name],
        },
        logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        cronJobLock: { acquire: vi.fn().mockResolvedValue(true), release: vi.fn() },
      });

      await service.trigger(cronJob.id, Date.now());

      expect(cronJob.increment).toHaveBeenCalledWith(
        successful ? ['limitExecuted', 'allExecuted', 'successExecuted'] : ['limitExecuted', 'allExecuted'],
      );
      expect(plugin.events).toHaveLength(ready && !sync ? 1 : 0);
    },
  );

  it('dispatches enabled tenants without overlapping descendant scopes', async () => {
    const workflow = {
      key: 'tenant-workflow',
      config: { collection: 'tenantCollectionA' },
      getNodes: vi.fn().mockResolvedValue([{ config: { collection: 'tenantCollectionB' } }]),
    };
    const cronJob = model({
      id: 1,
      enabled: true,
      workflowKey: workflow.key,
      repeat: null,
      limit: null,
      limitExecuted: 0,
    });
    Object.assign(cronJob, {
      increment: vi.fn(),
      update: vi.fn(),
    });
    const tenants = [
      model({ id: 'root', name: 'Root', parentId: null, path: '/root/', enabled: true }),
      model({ id: 'child', name: 'Child', parentId: 'root', path: '/root/child/', enabled: true }),
      model({
        id: 'grandchild',
        name: 'Grandchild',
        parentId: 'child',
        path: '/root/child/grandchild/',
        enabled: true,
      }),
      model({ id: 'unrelated', name: 'Unrelated', parentId: null, path: '/unrelated/', enabled: true }),
      model({ id: 'disabled', name: 'Disabled', parentId: 'root', path: '/root/disabled/', enabled: false }),
    ];
    const triggerWorkflow = vi.fn().mockResolvedValue({
      execution: { status: EXECUTION_STATUS.RESOLVED },
    });
    const repositories = {
      cronJobs: { findOne: vi.fn().mockResolvedValue(cronJob) },
      workflows: { findOne: vi.fn().mockResolvedValue(workflow) },
      tenants: {
        find: vi.fn().mockResolvedValue(tenants.filter((tenant) => tenant.enabled)),
        findOne: vi
          .fn()
          .mockImplementation(({ filter }) =>
            Promise.resolve(tenants.find((tenant) => `${tenant.get('id')}` === `${filter.id}`)),
          ),
      },
    };
    const service = new StaticScheduleTrigger();
    Object.assign(service as any, {
      app: {
        pm: {
          get: (name) =>
            name === 'workflow' ? { isReady: true, isWorkflowSync: () => true, trigger: triggerWorkflow } : null,
        },
        dataSourceManager: {
          dataSources: new Map([
            [
              'main',
              {
                collectionManager: {
                  getCollection: (name: string) => {
                    if (name === 'tenantCollectionA') {
                      return { options: { tenancy: 'tenantInherited', legacyDataTenantIds: ['grandchild'] } };
                    }
                    if (name === 'tenantCollectionB') {
                      return { options: { tenancy: 'tenantScoped', legacyDataTenantIds: ['child'] } };
                    }
                    return null;
                  },
                },
              },
            ],
          ]),
        },
      },
      db: {
        getRepository: (name: keyof typeof repositories) => repositories[name],
      },
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      cronJobLock: { acquire: vi.fn().mockResolvedValue(true), release: vi.fn().mockResolvedValue(undefined) },
    });

    await service.trigger(cronJob.id, Date.now());

    expect(repositories.tenants.find).toHaveBeenCalledWith({
      filter: { enabled: true },
      useMaster: true,
      transaction: null,
    });
    expect(triggerWorkflow).toHaveBeenCalledTimes(4);
    const states = Object.fromEntries(
      triggerWorkflow.mock.calls.map((call) => [call[2].context.state.currentTenantId, call[2].context.state]),
    );
    expect(Object.keys(states).sort()).toEqual(['child', 'grandchild', 'root', 'unrelated']);
    for (const state of Object.values(states)) {
      expect(state.currentLegacyDataTenantIds).toEqual([]);
      expect(state.workflowExcludeLegacyData).toBeUndefined();
    }
    expect(states.root.currentTenantDescendantIds).toEqual([]);
    expect(states.child.currentTenantDescendantIds).toEqual([]);
    expect(states.grandchild.currentTenantDescendantIds).toEqual([]);
    expect(states.unrelated.currentTenantDescendantIds).toEqual([]);
  });

  it('retries tenant discovery failures without consuming the cron occurrence', async () => {
    const due = Date.now();
    const workflow = {
      key: 'tenant-workflow',
      getNodes: vi.fn().mockRejectedValue(new Error('tenant query unavailable')),
    };
    const cronJob = model({
      id: 4,
      enabled: true,
      workflowKey: workflow.key,
      repeat: null,
      limit: 1,
      limitExecuted: 0,
    });
    Object.assign(cronJob, { increment: vi.fn(), update: vi.fn() });
    const plugin = { isReady: true, isWorkflowSync: () => true, trigger: vi.fn() };
    const service = new StaticScheduleTrigger();
    Object.assign(service as any, {
      app: { pm: { get: () => plugin } },
      db: {
        getRepository: (name) =>
          ({
            cronJobs: { findOne: vi.fn().mockResolvedValue(cronJob) },
            workflows: { findOne: vi.fn().mockResolvedValue(workflow) },
          })[name],
      },
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      cronJobLock: { acquire: vi.fn().mockResolvedValue(true), release: vi.fn() },
    });
    const schedule = vi.spyOn(service, 'schedule').mockImplementation(() => {});

    await service.trigger(cronJob.id, due);

    expect(cronJob.increment).not.toHaveBeenCalled();
    expect(cronJob.update).not.toHaveBeenCalled();
    expect(plugin.trigger).not.toHaveBeenCalled();
    expect(schedule).toHaveBeenCalledWith(cronJob, due, true, 1000);
  });

  it('triggers a workflow with shared collections only once without tenant context', async () => {
    const workflow = {
      key: 'shared-workflow',
      getNodes: vi.fn().mockResolvedValue([{ config: { collection: 'sharedContracts' } }]),
    };
    const cronJob = model({
      id: 2,
      enabled: true,
      workflowKey: workflow.key,
      repeat: null,
      limit: null,
      limitExecuted: 0,
    });
    Object.assign(cronJob, {
      increment: vi.fn(),
      update: vi.fn(),
    });
    const triggerWorkflow = vi.fn().mockResolvedValue({
      execution: { status: EXECUTION_STATUS.RESOLVED },
    });
    const service = new StaticScheduleTrigger();
    Object.assign(service as any, {
      app: {
        pm: {
          get: (name) =>
            name === 'workflow' ? { isReady: true, isWorkflowSync: () => true, trigger: triggerWorkflow } : null,
        },
        dataSourceManager: {
          dataSources: new Map([
            [
              'main',
              {
                collectionManager: {
                  getCollection: () => ({ options: {} }),
                },
              },
            ],
          ]),
        },
      },
      db: {
        getRepository: (name: string) =>
          ({
            cronJobs: { findOne: vi.fn().mockResolvedValue(cronJob) },
            workflows: { findOne: vi.fn().mockResolvedValue(workflow) },
          })[name],
      },
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      cronJobLock: { acquire: vi.fn().mockResolvedValue(true), release: vi.fn().mockResolvedValue(undefined) },
    });

    await service.trigger(cronJob.id, Date.now());

    expect(triggerWorkflow).toHaveBeenCalledTimes(1);
    expect(triggerWorkflow.mock.calls[0][2].context).toBeNull();
  });
});
