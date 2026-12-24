import { createMockServer, type MockServer } from '@tachybase/test';

import { isolatedPostgresDatabase } from '../../../../../../module-tenant/src/server/__tests__/access-control/database';
import { EXECUTION_STATUS } from '../../../constants';
import { getWorkflowTenantContexts } from '../../../helpers/tenant-context';
import StaticScheduleTrigger from '../../../triggers/ScheduleTrigger/StaticScheduleTrigger';
import { waitForWorkflowIdle } from '../../utils';

vi.mock('../../../helpers/tenant-context', () => ({ getWorkflowTenantContexts: vi.fn() }));

describe('static schedule durable occurrence limits and recovery', () => {
  let app: MockServer;
  let plugin;
  let scheduler;
  let current;
  let due;
  let schedule;
  beforeAll(async () => {
    const postgresUrl = process.env.TENANT_ACCESS_TEST_DATABASE_URL;
    const postgres = postgresUrl ? isolatedPostgresDatabase(postgresUrl) : null;
    const database = postgres ? { ...postgres.options } : { dialect: 'sqlite', storage: ':memory:' };
    await postgres?.close();
    app = await createMockServer({
      database,
      plugins: ['error-handler', 'collection', 'user', 'workflow'],
    });
    plugin = app.pm.get('workflow');
    scheduler = new StaticScheduleTrigger(plugin);
  });
  beforeEach(async () => {
    due = Math.ceil((Date.now() + 60000) / 1000) * 1000;
    vi.mocked(getWorkflowTenantContexts).mockResolvedValue([null]);
    schedule = vi.spyOn(scheduler, 'schedule').mockImplementation(() => {});
    current = await app.db.getRepository('workflows').create({
      values: {
        type: 'schedule',
        enabled: true,
        config: { mode: 0, startsOn: new Date(due).toISOString(), repeat: 2000, limit: 2 },
      },
    });
    schedule.mockClear();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await app.db.getModel('workflows').update({ enabled: false }, { where: {} });
    await waitForWorkflowIdle(app);
    await app.db.getRepository('jobs').destroy({ filter: {} });
    await app.db.getRepository('executions').destroy({ filter: {} });
    await app.db.getRepository('workflows').destroy({ filter: {} });
  });
  afterAll(() => app.destroy());
  const stored = async () => (await current.reload()).options.staticSchedule;

  it('retries discovery failures without consuming the last occurrence', async () => {
    await current.update({ config: { ...current.config, limit: 1 } });
    vi.mocked(getWorkflowTenantContexts).mockRejectedValueOnce(new Error('tenant query unavailable'));
    await scheduler.trigger(current, due);
    expect((await stored())?.count ?? 0).toBe(0);
    expect(schedule).toHaveBeenCalledWith(expect.objectContaining({ id: current.id }), due, true, 1000);
    await scheduler.trigger(current, due);
    expect((await stored()).count).toBe(1);
    expect(await current.countExecutions()).toBe(1);
  });

  it('keeps an occurrence pending when tenant discovery returns no enabled receivers', async () => {
    vi.mocked(getWorkflowTenantContexts).mockResolvedValueOnce([]).mockResolvedValueOnce([null]);

    await scheduler.trigger(current, due);

    expect((await stored())?.count ?? 0).toBe(0);
    expect((await stored()).pendingOccurrence).toMatchObject({ time: due, workflowId: current.id });
    expect(schedule).toHaveBeenCalledWith(expect.objectContaining({ id: current.id }), due, true, 1000);

    await scheduler.trigger(current, due);

    expect((await stored()).count).toBe(1);
    expect(await current.countExecutions()).toBe(1);
  });

  it('catches up missed repeat times after a pending occurrence succeeds', async () => {
    const recoveryTime = Math.floor((Date.now() - 5000) / 1000) * 1000;
    await current.update({
      config: { ...current.config, startsOn: new Date(recoveryTime).toISOString(), repeat: 2000, limit: 2 },
    });
    vi.mocked(getWorkflowTenantContexts).mockRejectedValueOnce(new Error('tenant query unavailable'));

    await scheduler.trigger(current, recoveryTime);
    schedule.mockClear();
    await scheduler.trigger(current, recoveryTime);

    expect((await stored()).count).toBe(1);
    expect(schedule).toHaveBeenCalledWith(expect.objectContaining({ id: current.id }), recoveryTime + 2000);
  });

  it.each([
    { label: 'one-time', repeat: false },
    { label: 'repeating', repeat: 3600000 },
  ])('recovers a pending $label occurrence after scheduler recreation', async ({ repeat }) => {
    const recoveryTime = Math.floor((Date.now() - 5000) / 1000) * 1000;
    await current.update({
      config: { ...current.config, startsOn: new Date(recoveryTime).toISOString(), repeat, limit: 1 },
    });
    vi.mocked(getWorkflowTenantContexts).mockRejectedValueOnce(new Error('tenant query unavailable'));

    await scheduler.trigger(current, recoveryTime);

    expect((await stored()).pendingOccurrence).toMatchObject({ time: recoveryTime, workflowId: current.id });
    expect((await stored()).count).toBe(0);

    const recovered = await app.db.getRepository('workflows').findOne({ filterByTk: current.id });
    const restartedScheduler = new StaticScheduleTrigger(plugin);
    const scheduled = vi.spyOn(restartedScheduler, 'schedule').mockImplementation(() => {});
    restartedScheduler.inspect([recovered]);

    expect(scheduled).toHaveBeenCalledWith(expect.objectContaining({ id: current.id }), recoveryTime, true);
    await restartedScheduler.trigger(recovered, recoveryTime);

    expect((await stored()).count).toBe(1);
    expect((await stored()).lastTime).toBe(recoveryTime);
    expect((await stored()).pendingOccurrence).toBeUndefined();
    restartedScheduler.off(recovered);
  });
  it('confirms all tenant deliveries before consuming one occurrence and rejects duplicates', async () => {
    vi.mocked(getWorkflowTenantContexts).mockResolvedValue(
      ['A', 'B', 'C'].map((id) => ({ state: { currentTenantId: id } })) as any,
    );
    await scheduler.trigger(current, due);
    await waitForWorkflowIdle(app);
    expect(await current.countExecutions()).toBe(3);
    expect((await stored()).count).toBe(1);
    await scheduler.trigger(current, due);
    expect(await current.countExecutions()).toBe(3);
    await scheduler.trigger(current, due + 2000);
    await waitForWorkflowIdle(app);
    expect(await current.countExecutions()).toBe(6);
    expect((await stored()).count).toBe(2);
  });

  it('can dispatch committed queued deliveries without an in-memory event', async () => {
    vi.mocked(getWorkflowTenantContexts).mockResolvedValue(
      ['A', 'B', 'C'].map((id) => ({ state: { currentTenantId: id } })) as any,
    );
    const dispatch = vi.spyOn(plugin, 'dispatch').mockImplementation(() => {});
    try {
      await scheduler.trigger(current, due);
      const executions = await current.getExecutions();
      expect(executions).toHaveLength(3);
      expect(executions.map((execution) => execution.status)).toEqual(Array(3).fill(EXECUTION_STATUS.QUEUEING));
      expect((await stored()).count).toBe(1);
      expect(plugin.events).toHaveLength(0);
      expect(plugin.pending).toHaveLength(0);
    } finally {
      dispatch.mockRestore();
    }
    plugin.dispatch();
    await waitForWorkflowIdle(app);
    expect((await current.getExecutions()).every((execution) => execution.status === EXECUTION_STATUS.RESOLVED)).toBe(
      true,
    );
  });

  it('serializes concurrent deliveries of the same occurrence', async () => {
    await Promise.all([scheduler.trigger(current, due), scheduler.trigger(current, due)]);
    await waitForWorkflowIdle(app);
    expect(await current.countExecutions()).toBe(1);
    expect((await stored()).count).toBe(1);
  });

  it('rolls back partial tenant admission and retries the same occurrence', async () => {
    vi.mocked(getWorkflowTenantContexts).mockResolvedValue(
      ['A', 'B', 'C'].map((id) => ({ state: { currentTenantId: id } })) as any,
    );
    const model = app.db.getModel('executions');
    const failure = async (execution) => {
      if (execution.tenantId === 'B') throw new Error('tenant admission failed');
    };
    model.addHook('beforeCreate', 'admission-failure', failure);
    try {
      await scheduler.trigger(current, due);
      expect(await current.countExecutions()).toBe(0);
      expect((await stored())?.count ?? 0).toBe(0);
      expect((await current.reload()).allExecuted).toBe(0);
    } finally {
      model.removeHook('beforeCreate', 'admission-failure');
    }
    await scheduler.trigger(current, due);
    await waitForWorkflowIdle(app);
    expect(await current.countExecutions()).toBe(3);
    expect((await stored()).count).toBe(1);
  });

  it('recovers from a failed historical count query', async () => {
    const executionModel = app.db.getModel('executions');
    const findAll = executionModel.findAll;
    const spy = vi.spyOn(executionModel, 'findAll').mockImplementation(function (options) {
      if (options?.where?.key === current.key && options?.raw && options?.attributes?.length === 2) {
        return Promise.reject(new Error('history unavailable'));
      }
      return findAll.call(this, options);
    });
    await scheduler.trigger(current, due);
    spy.mockRestore();
    expect((await stored())?.count ?? 0).toBe(0);
    expect(schedule).toHaveBeenCalledWith(expect.anything(), due, true, 1000);
    await scheduler.trigger(current, due);
    expect((await stored()).count).toBe(1);
  });

  it('rolls back a failed counter save without using its mutated instance state', async () => {
    const prototype = app.db.getModel('workflows').prototype;
    const original = prototype.update;
    const spy = vi.spyOn(prototype, 'update').mockImplementationOnce(async function (values, options) {
      await original.call(this, values, options);
      throw new Error('counter confirmation failed');
    });
    await scheduler.trigger(current, due);
    spy.mockRestore();
    expect(await current.countExecutions()).toBe(0);
    expect((await stored())?.count ?? 0).toBe(0);
    expect(schedule).toHaveBeenCalledWith(expect.anything(), due, true, 1000);
    await scheduler.trigger(current, due);
    expect((await stored()).count).toBe(1);
  });

  it('shares the committed limit across revisions and when switching back', async () => {
    await scheduler.trigger(current, due);
    await waitForWorkflowIdle(app);
    const first = current;
    current = await app.db.getRepository('workflows').create({
      values: {
        key: first.key,
        type: 'schedule',
        enabled: true,
        config: first.config,
        allExecuted: first.allExecuted,
      },
    });
    await scheduler.trigger(current, due + 2000);
    await waitForWorkflowIdle(app);
    expect((await stored()).count).toBe(2);
    expect((await first.reload()).options.staticSchedule.count).toBe(2);
    expect(scheduler.getNextTime({ key: first.key, config: first.config, options: {} }, new Date(due))).toBeNull();
    await first.update({ enabled: true });
    await scheduler.trigger(first, due + 4000);
    expect(await app.db.getModel('executions').count({ where: { key: first.key } })).toBe(2);
  });

  it('does not charge Cron tenant executions against an already migrated static occurrence limit', async () => {
    await scheduler.trigger(current, due);
    await waitForWorkflowIdle(app);
    expect((await stored()).count).toBe(1);
    for (const tenantId of ['A', 'B']) {
      await current.reload();
      await plugin.trigger(
        current,
        { date: new Date(due + 1000) },
        {
          eventKey: `cron@${due + 1000}@${tenantId}`,
          context: { state: { currentTenantId: tenantId } },
        },
      );
      await waitForWorkflowIdle(app);
    }
    // Retention must not make known Cron executions look like unaccounted legacy occurrences.
    await app.db.getModel('executions').destroy({ where: { tenantId: 'A' } });
    await scheduler.trigger(current, due + 2000);
    await waitForWorkflowIdle(app);
    expect((await stored()).count).toBe(2);
    expect(await current.countExecutions()).toBe(3);
    expect((await stored()).lastTime).toBe(due + 2000);
  });

  it('reconciles executions from an older scheduler before enforcing the shared limit', async () => {
    await current.update({ config: { ...current.config, limit: 4 } });
    await scheduler.trigger(current, due);
    await waitForWorkflowIdle(app);
    const olderVersion = current;

    current = await app.db.getRepository('workflows').create({
      values: {
        key: olderVersion.key,
        type: 'schedule',
        enabled: true,
        config: olderVersion.config,
        allExecuted: olderVersion.allExecuted,
        options: olderVersion.options,
      },
    });
    await scheduler.trigger(current, due + 2000);
    await waitForWorkflowIdle(app);
    expect((await stored()).count).toBe(2);

    // Older scheduler versions synchronize all workflow versions by key, but do not update staticSchedule.
    await olderVersion.reload();
    await app.db
      .getModel('workflows')
      .update({ allExecuted: olderVersion.allExecuted + 1 }, { where: { key: current.key } });
    await scheduler.trigger(current, due + 4000);
    await waitForWorkflowIdle(app);

    expect(await app.db.getModel('executions').count({ where: { key: current.key } })).toBe(3);
    expect((await stored()).count).toBe(4);
  });

  it('retains actual legacy usage when a current Cron execution advances its watermark', async () => {
    await current.update({ config: { ...current.config, limit: 4 } });
    await scheduler.trigger(current, due);
    await waitForWorkflowIdle(app);
    await current.reload();
    await app.db
      .getModel('workflows')
      .update({ allExecuted: current.allExecuted + 1 }, { where: { key: current.key } });
    await current.reload();
    await plugin.trigger(current, { date: new Date(due + 1000) }, { eventKey: 'cron-legacy-reconciliation' });
    await waitForWorkflowIdle(app);
    await scheduler.trigger(current, due + 2000);
    await waitForWorkflowIdle(app);
    expect((await stored()).count).toBe(3);
    expect((await stored()).lastTime).toBe(due + 2000);
  });

  it('preserves deleted legacy usage and deduplicates retained tenant fan-out', async () => {
    await current.update({ allExecuted: 5, config: { ...current.config, limit: 5 } });
    await app.db.getModel('executions').bulkCreate(
      ['A', 'B', 'C'].map((tenantId) => ({
        workflowId: current.id,
        key: current.key,
        tenantId,
        context: { date: new Date(due - 2000) },
        status: 1,
      })),
      { hooks: false },
    );
    await scheduler.trigger(current, due);
    await waitForWorkflowIdle(app);
    // One retained occurrence + two missing historical executions + the new occurrence.
    expect((await stored()).count).toBe(4);
    await scheduler.trigger(current, due + 2000);
    await waitForWorkflowIdle(app);
    expect((await stored()).count).toBe(5);
    await scheduler.trigger(current, due + 4000);
    expect(await current.countExecutions()).toBe(5);
  });

  it('lets preparation waiters finish after a cancelled transaction rolls back', async () => {
    let release!: () => void;
    let entered!: () => void;
    const discovered = new Promise<void>((resolve) => (entered = resolve));
    const hold = new Promise<void>((resolve) => (release = resolve));
    vi.mocked(getWorkflowTenantContexts).mockImplementationOnce(async () => {
      entered();
      await hold;
      return [null];
    });
    const pending = scheduler.trigger(current, due);
    await discovered;
    const waiting = plugin.prepare();
    scheduler.off(current);
    release();
    await expect(Promise.all([pending, waiting])).resolves.toBeDefined();
    expect(await current.countExecutions()).toBe(0);
    expect((await stored())?.count ?? 0).toBe(0);
  });

  it('does not reschedule or commit after cancellation during discovery', async () => {
    vi.mocked(getWorkflowTenantContexts).mockImplementationOnce(async () => {
      scheduler.off(current);
      throw new Error('cancelled');
    });
    await scheduler.trigger(current, due);
    expect(schedule).toHaveBeenCalledTimes(1);
    expect(schedule).toHaveBeenCalledWith(expect.anything(), null, false);
    expect(await current.countExecutions()).toBe(0);
    expect((await stored())?.count ?? 0).toBe(0);
  });
});
