import { getWorkflowTenantContexts } from '../../../helpers/tenant-context';
import StaticScheduleTrigger from '../../../triggers/ScheduleTrigger/StaticScheduleTrigger';

vi.mock('../../../helpers/tenant-context', () => ({ getWorkflowTenantContexts: vi.fn() }));

describe('static schedule tenant recovery and occurrence limits', () => {
  afterEach(() => vi.restoreAllMocks());
  function fixture() {
    const due = Math.ceil((Date.now() + 60000) / 1000) * 1000;
    const current = {
      id: 1,
      key: 'schedule',
      allExecuted: 0,
      config: { startsOn: new Date(due).toISOString(), repeat: 2000, limit: 2 },
      options: { staticSchedule: { count: 0 } },
      update: vi.fn(async (values) => Object.assign(current, values)),
    };
    const plugin: any = {
      app: { on: vi.fn(), db: { getRepository: () => ({ findOne: async () => current }) }, dataSourceManager: {} },
      trigger: vi.fn(async () => {
        current.allExecuted++;
      }),
      getLogger: () => ({ error: vi.fn() }),
    };
    const scheduler = new StaticScheduleTrigger(plugin);
    const schedule = vi.spyOn(scheduler, 'schedule').mockImplementation(() => {});
    return { due, current, plugin, scheduler, schedule };
  }
  it('continues repeating after tenant context discovery fails', async () => {
    const f = fixture();
    vi.mocked(getWorkflowTenantContexts).mockRejectedValueOnce(new Error('tenant query unavailable'));
    await f.scheduler.trigger(f.current, f.due);
    expect(f.schedule).toHaveBeenCalledWith(f.current, f.due + 2000);
    expect(f.current.options.staticSchedule.count).toBe(1);
  });
  it('counts occurrences independently of the tenant fan-out and rejects duplicate delivery', async () => {
    const f = fixture();
    vi.mocked(getWorkflowTenantContexts).mockResolvedValue(
      [1, 2, 3].map((id) => ({ state: { currentTenantId: id } })) as any,
    );
    await f.scheduler.trigger(f.current, f.due);
    expect(f.plugin.trigger).toHaveBeenCalledTimes(3);
    expect(f.schedule).toHaveBeenCalledWith(f.current, f.due + 2000);
    await f.scheduler.trigger(f.current, f.due);
    expect(f.plugin.trigger).toHaveBeenCalledTimes(3);
    await f.scheduler.trigger(f.current, f.due + 2000);
    expect(f.plugin.trigger).toHaveBeenCalledTimes(6);
    expect(f.schedule).toHaveBeenCalledTimes(1);
  });
  it('does not reschedule after cancellation during failed context discovery', async () => {
    const f = fixture();
    vi.mocked(getWorkflowTenantContexts).mockImplementationOnce(async () => {
      f.scheduler.off(f.current);
      throw new Error('cancelled');
    });
    await f.scheduler.trigger(f.current, f.due);
    expect(f.schedule).toHaveBeenCalledTimes(1);
    expect(f.schedule).toHaveBeenCalledWith(f.current, null, false);
  });
});
