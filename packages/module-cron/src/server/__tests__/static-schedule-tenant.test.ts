import { EXECUTION_STATUS, PluginWorkflow } from '@tachybase/module-workflow';

import { describe, expect, it, vi } from 'vitest';

import { CRON_JOB_LOCK_TTL } from '../service/CronJobLock';
import { StaticScheduleTrigger } from '../service/StaticScheduleTrigger';

function model(values: Record<string, any>) {
  return {
    ...values,
    get: (key: string) => values[key],
    toJSON: () => ({ ...values }),
  };
}

function occurrenceStore() {
  return {
    findOne: vi.fn().mockResolvedValue(null),
    create: vi.fn().mockImplementation(async ({ values }) => values),
    destroy: vi.fn(),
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
              cronJobOccurrences: occurrenceStore(),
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
      cronJobOccurrences: occurrenceStore(),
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

  it.each([
    { releaseResult: true, retryDelay: 1000 },
    { releaseResult: false, retryDelay: CRON_JOB_LOCK_TTL + 1000 },
  ])('retries discovery failures after lock release: $releaseResult', async ({ releaseResult, retryDelay }) => {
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
    }) as any;
    Object.assign(cronJob, { increment: vi.fn(), update: vi.fn() });
    const plugin = { isReady: true, isWorkflowSync: () => true, trigger: vi.fn() };
    let releaseLock!: () => void;
    let lockReleaseResult = true;
    const lockRelease = new Promise<boolean>((resolve) => {
      releaseLock = () => resolve(lockReleaseResult);
    });
    const release = vi.fn(() => lockRelease);
    const service = new StaticScheduleTrigger();
    Object.assign(service as any, {
      app: { pm: { get: () => plugin } },
      db: {
        getRepository: (name) =>
          ({
            cronJobOccurrences: occurrenceStore(),
            cronJobs: { findOne: vi.fn().mockResolvedValue(cronJob) },
            workflows: { findOne: vi.fn().mockResolvedValue(workflow) },
          })[name],
      },
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      cronJobLock: { acquire: vi.fn().mockResolvedValue(true), release },
    });
    const schedule = vi.spyOn(service, 'schedule').mockImplementation(() => {});

    const triggering = service.trigger(cronJob.id, due);
    await vi.waitFor(() => expect(release).toHaveBeenCalledWith(cronJob.id, due));
    expect(schedule).not.toHaveBeenCalled();
    lockReleaseResult = releaseResult;
    releaseLock();
    await triggering;

    expect(cronJob.increment).not.toHaveBeenCalled();
    expect(cronJob.update).not.toHaveBeenCalled();
    expect(plugin.trigger).not.toHaveBeenCalled();
    expect(schedule).toHaveBeenCalledWith(cronJob, due, true, retryDelay, workflow.key, true);
  });

  it('preserves the workflow binding across long-delay timer rescheduling', async () => {
    vi.useFakeTimers();
    try {
      const workflowKey = 'scheduled-workflow';
      const cronJob = model({ id: 6, workflowKey: 'updated-workflow' });
      const service = new StaticScheduleTrigger();
      const due = Date.now() + 2 ** 31;

      service.schedule(cronJob as any, due, true, 0, workflowKey);
      const reschedule = vi.spyOn(service, 'schedule').mockImplementation(() => {});

      await vi.advanceTimersByTimeAsync(2 ** 31 - 1);

      expect(reschedule).toHaveBeenCalledWith(cronJob, due, true, 0, workflowKey, false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not retry a due occurrence after its workflow binding changes', async () => {
    const due = Date.now();
    const workflow = { key: 'new-workflow', getNodes: vi.fn().mockResolvedValue([]) };
    const cronJob = model({ id: 5, workflowKey: workflow.key, enabled: true }) as any;
    const workflowFindOne = vi.fn().mockResolvedValue(workflow);
    const service = new StaticScheduleTrigger();
    Object.assign(service as any, {
      db: {
        getRepository: (name) =>
          ({
            cronJobOccurrences: occurrenceStore(),
            cronJobs: { findOne: vi.fn().mockResolvedValue(cronJob) },
            workflows: { findOne: workflowFindOne },
          })[name],
      },
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      cronJobLock: { acquire: vi.fn().mockResolvedValue(true), release: vi.fn().mockResolvedValue(undefined) },
    });
    const schedule = vi.spyOn(service, 'schedule').mockImplementation(() => {});

    await service.trigger(cronJob.id, due, 'old-workflow');

    expect(workflowFindOne).not.toHaveBeenCalled();
    expect(schedule).not.toHaveBeenCalled();
    expect((StaticScheduleTrigger as any).inspectFields).toContain('workflowKey');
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
            cronJobOccurrences: occurrenceStore(),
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
