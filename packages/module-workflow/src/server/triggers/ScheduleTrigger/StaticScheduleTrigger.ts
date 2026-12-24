import parser from 'cron-parser';

import { getWorkflowTenantContexts } from '../../helpers/tenant-context';
import type Plugin from '../../Plugin';
import { parseDateWithoutMs, SCHEDULE_MODE } from './utils';

const MAX_SAFE_INTERVAL = 2147483647;

type PendingStaticOccurrence = {
  time: number;
  workflowId: number | string;
  startsOn: unknown;
  repeat: unknown;
  endsOn: unknown;
  limit: unknown;
};

export default class StaticScheduleTrigger {
  private timers: Map<string, NodeJS.Timeout | null> = new Map();

  private cancellations = new Map<string, object>();

  private lifecycle = {};

  private occurrenceCounts = new Map<string, number>();

  constructor(public workflow: Plugin) {
    workflow.app.on('afterStart', async () => {
      const lifecycle = this.lifecycle;
      const cancellations = new Map(this.cancellations);
      const WorkflowRepo = this.workflow.app.db.getRepository('workflows');
      const workflows = await WorkflowRepo.find({
        useMaster: true,
        transaction: null,
        filter: { enabled: true, type: 'schedule', 'config.mode': SCHEDULE_MODE.STATIC },
      });
      if (this.lifecycle !== lifecycle) return;

      this.inspect(
        workflows.filter(
          (workflow) => this.cancellations.get(`${workflow.id}`) === cancellations.get(`${workflow.id}`),
        ),
      );
    });

    workflow.app.on('beforeStop', () => {
      this.lifecycle = {};
      for (const timer of this.timers.values()) {
        clearInterval(timer);
      }
      this.timers.clear();
    });
  }

  inspect(workflows) {
    const now = new Date();

    workflows.forEach((workflow) => {
      const nextTime = this.getNextTime(workflow, now);
      if (nextTime) {
        this.workflow
          .getLogger(workflow.id)
          .info(`caching scheduled workflow will run at: ${new Date(nextTime).toISOString()}`);
      } else {
        this.workflow.getLogger(workflow.id).info('workflow will not be scheduled');
      }
      const pending = workflow.options?.staticSchedule?.pendingOccurrence as PendingStaticOccurrence | undefined;
      const isPending =
        pending &&
        String(pending.workflowId) === String(workflow.id) &&
        pending.time === nextTime &&
        pending.startsOn === workflow.config.startsOn &&
        pending.repeat === workflow.config.repeat &&
        pending.endsOn === workflow.config.endsOn &&
        pending.limit === workflow.config.limit;
      this.schedule(workflow, nextTime, nextTime >= now.getTime() || isPending);
    });
  }

  getNextTime({ id, key, config, options }, currentDate, nextSecond = false) {
    const count = Math.max(options?.staticSchedule?.count ?? 0, this.occurrenceCounts.get(key) ?? 0);
    if (config.limit && count >= config.limit) {
      return null;
    }
    const pending = options?.staticSchedule?.pendingOccurrence as PendingStaticOccurrence | undefined;
    if (
      pending &&
      String(pending.workflowId) === String(id) &&
      pending.startsOn === config.startsOn &&
      pending.repeat === config.repeat &&
      pending.endsOn === config.endsOn &&
      pending.limit === config.limit &&
      pending.time > (options?.staticSchedule?.lastTime ?? 0)
    ) {
      return pending.time;
    }
    if (!config.startsOn) {
      return null;
    }
    currentDate.setMilliseconds(nextSecond ? 1000 : 0);
    const timestamp = currentDate.getTime();
    const startTime = parseDateWithoutMs(config.startsOn);
    const endTime = config.repeat && config.endsOn ? parseDateWithoutMs(config.endsOn) : null;
    if (startTime > timestamp) {
      return endTime != null && startTime > endTime ? null : startTime;
    }
    if (config.repeat) {
      if (endTime && endTime < timestamp) {
        return null;
      }
      if (typeof config.repeat === 'string') {
        const interval = parser.parseExpression(config.repeat, { currentDate });
        const next = interval.next().getTime();
        return endTime != null && next > endTime ? null : next;
      } else if (typeof config.repeat === 'number') {
        const next = timestamp + config.repeat - ((timestamp - startTime) % config.repeat);
        return endTime != null && next > endTime ? null : next;
      } else {
        return null;
      }
    } else {
      if (startTime < timestamp) {
        return null;
      }
      return timestamp;
    }
  }

  schedule(workflow, nextTime, toggle = true, retryDelay = 0) {
    if (toggle) {
      if (!Number.isFinite(nextTime)) return;
      const key = `${workflow.id}@${nextTime}`;
      if (!this.timers.has(key)) {
        const interval = Math.max(nextTime - Date.now(), retryDelay);
        if (interval > MAX_SAFE_INTERVAL) {
          this.timers.set(
            key,
            setTimeout(() => {
              this.timers.delete(key);
              this.schedule(workflow, nextTime);
            }, MAX_SAFE_INTERVAL),
          );
        } else {
          this.timers.set(
            key,
            setTimeout(() => {
              if (Date.now() < nextTime) {
                this.timers.delete(key);
                this.schedule(workflow, nextTime);
                return;
              }

              this.trigger(workflow, nextTime).catch((error) => {
                this.workflow.getLogger(workflow.id).error('failed to trigger static schedule', error);
              });
            }, interval),
          );
        }
      }
    } else {
      for (const [key, timer] of this.timers.entries()) {
        if (key.startsWith(`${workflow.id}@`)) {
          clearTimeout(timer);
          this.timers.delete(key);
        }
      }
    }
  }

  private getSharedState(versions) {
    return versions.reduce(
      (result, version) => {
        const schedule = version.options?.staticSchedule;
        const isLatest = Number(schedule?.lastTime || 0) >= result.lastTime;
        return {
          count: Math.max(result.count, Number(schedule?.count || 0)),
          lastTime: Math.max(result.lastTime, Number(schedule?.lastTime || 0)),
          allExecutedByVersion: isLatest ? schedule?.allExecutedByVersion : result.allExecutedByVersion,
          pendingOccurrence: isLatest ? schedule?.pendingOccurrence : result.pendingOccurrence,
        };
      },
      {
        count: 0,
        lastTime: 0,
        allExecutedByVersion: undefined as Record<string, number> | undefined,
        pendingOccurrence: undefined as PendingStaticOccurrence | undefined,
      },
    );
  }

  private async saveSharedState(versions, state, transaction) {
    for (const version of versions) {
      await version.update(
        { options: { ...version.options, staticSchedule: state } },
        { transaction, hooks: false, silent: true },
      );
    }
  }

  private matchesPendingOccurrence(pending: PendingStaticOccurrence, workflow) {
    return (
      pending &&
      workflow &&
      String(pending.workflowId) === String(workflow.id) &&
      pending.startsOn === workflow.config.startsOn &&
      pending.repeat === workflow.config.repeat &&
      pending.endsOn === workflow.config.endsOn &&
      pending.limit === workflow.config.limit
    );
  }

  private createPendingOccurrence(workflow, time): PendingStaticOccurrence {
    return {
      time,
      workflowId: workflow.id,
      startsOn: workflow.config.startsOn,
      repeat: workflow.config.repeat,
      endsOn: workflow.config.endsOn,
      limit: workflow.config.limit,
    };
  }

  private async ensurePendingOccurrence(workflow, time, active) {
    let accepted = false;
    const db = this.workflow.app.db;
    await this.workflow.withScheduledExecutionTransaction(async (transaction) => {
      if (!active()) return;
      const versions = await db.getModel('workflows').findAll({
        where: { key: workflow.key },
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      const current = versions.find((version) => String(version.id) === String(workflow.id));
      if (
        !current?.enabled ||
        current.type !== 'schedule' ||
        current.config.mode !== SCHEDULE_MODE.STATIC ||
        !active()
      ) {
        return;
      }

      let state = this.getSharedState(versions);
      if (state.lastTime >= time) return;

      const pending = state.pendingOccurrence as PendingStaticOccurrence | undefined;
      if (pending) {
        const pendingOwner = versions.find((version) => String(version.id) === String(pending.workflowId));
        if (pendingOwner?.enabled && this.matchesPendingOccurrence(pending, pendingOwner)) {
          accepted =
            String(pending.workflowId) === String(current.id) &&
            pending.time === time &&
            this.matchesPendingOccurrence(pending, current);
          return;
        }
        state = {
          count: state.count,
          lastTime: state.lastTime,
          allExecutedByVersion: state.allExecutedByVersion,
        };
      }

      const planned = {
        id: current.id,
        key: current.key,
        config: current.config,
        options: { ...current.options, staticSchedule: state },
      };
      if (this.getNextTime(planned, new Date(time - 1)) !== time) return;

      state = { ...state, pendingOccurrence: this.createPendingOccurrence(current, time) };
      await this.saveSharedState(versions, state, transaction);
      accepted = true;
    }, false);
    return accepted;
  }

  async trigger(workflow, time) {
    this.timers.delete(`${workflow.id}@${time}`);

    const cancellation = this.cancellations.get(`${workflow.id}`);
    const lifecycle = this.lifecycle;
    const db = this.workflow.app.db;
    let current = workflow;
    let retry = false;
    let confirmedCount: number | undefined;
    const active = () => this.lifecycle === lifecycle && this.cancellations.get(`${workflow.id}`) === cancellation;
    try {
      current = await db.getRepository('workflows').findOne({
        useMaster: true,
        transaction: null,
        filter: { id: workflow.id, enabled: true, type: 'schedule', 'config.mode': SCHEDULE_MODE.STATIC },
      });
      if (!current || !active()) return;
      if (!(await this.ensurePendingOccurrence(current, time, active)) || !active()) return;
      await this.workflow.withScheduledExecutionTransaction(async (transaction, enqueue) => {
        if (!active()) return;
        const versions = await db.getModel('workflows').findAll({
          where: { key: current.key },
          transaction,
          lock: transaction.LOCK.UPDATE,
        });
        current = versions.find((version) => String(version.id) === String(workflow.id));
        if (
          !current?.enabled ||
          current.type !== 'schedule' ||
          current.config.mode !== SCHEDULE_MODE.STATIC ||
          !active()
        )
          return;
        const schedules = versions.map((version) => version.options?.staticSchedule).filter(Boolean);
        let state = schedules.reduce(
          (result, schedule) => ({
            count: Math.max(result.count, schedule.count || 0),
            lastTime: Math.max(result.lastTime, schedule.lastTime || 0),
            allExecutedByVersion:
              Number(schedule.lastTime || 0) >= result.lastTime
                ? schedule.allExecutedByVersion
                : result.allExecutedByVersion,
          }),
          { count: 0, lastTime: 0, allExecutedByVersion: undefined as Record<string, number> | undefined },
        );
        if (!schedules.length || !state.allExecutedByVersion) {
          const sequelize = db.sequelize;
          const [row] = await db.getModel('executions').findAll({
            attributes: [
              [sequelize.fn('COUNT', sequelize.fn('DISTINCT', sequelize.json('context.date'))), 'count'],
              [sequelize.fn('COUNT', sequelize.col('id')), 'retained'],
            ],
            where: { key: current.key },
            raw: true,
            useMaster: true,
            transaction,
          });
          // Deleted history cannot reveal its fan-out. Preserve its lifetime allowance
          // conservatively once; all new occurrences count once regardless of tenants.
          const lifetime = Math.max(...versions.map((version) => Number(version.allExecuted || 0)));
          state.count = Math.max(
            state.count,
            Number(row?.count || 0) + Math.max(0, lifetime - Number(row?.retained || 0)),
          );
        } else {
          // allExecuted is synchronized across workflow versions sharing a key.
          state.count += Math.max(
            0,
            ...versions.map((version) => {
              const previous = state.allExecutedByVersion[`${version.id}`];
              return previous === undefined ? 0 : Number(version.allExecuted || 0) - Number(previous || 0);
            }),
          );
        }
        confirmedCount = state.count;
        // Keep database state separate from instances that a failed save could mutate.
        const planned = {
          id: current.id,
          key: current.key,
          config: current.config,
          options: { ...current.options, staticSchedule: state },
        };
        if (this.getNextTime(planned, new Date(time - 1)) !== time || state.lastTime >= time) return;
        const tenantContexts = await getWorkflowTenantContexts(db, this.workflow.app.dataSourceManager, current);
        if (tenantContexts.length === 0) {
          retry = true;
          return;
        }
        for (const context of tenantContexts) {
          if (!active()) throw new Error('Static schedule cancelled before confirmation');
          const event = { date: new Date(time), ...(context ? { state: context.state } : {}) };
          try {
            await enqueue(current, event, { context });
          } catch (error) {
            this.workflow
              .getLogger(workflow.id)
              .error(
                'failed to persist static schedule for tenant [' + (context?.state?.currentTenantId ?? 'shared') + ']',
                error,
              );
            throw error;
          }
        }
        if (!active()) throw new Error('Static schedule cancelled before confirmation');
        const executedVersions = await db.getModel('workflows').findAll({
          where: { key: current.key },
          attributes: ['id', 'allExecuted'],
          raw: true,
          transaction,
        });
        state = {
          count: state.count + 1,
          lastTime: time,
          allExecutedByVersion: Object.fromEntries(
            executedVersions.map((version) => [`${version.id}`, Number(version.allExecuted || 0)]),
          ),
        };
        confirmedCount = state.count;
        for (const version of versions) {
          await version.update(
            { options: { ...version.options, staticSchedule: state } },
            {
              transaction,
              hooks: false,
              silent: true,
            },
          );
        }
        if (!active()) throw new Error('Static schedule cancelled before confirmation');
      });
      if (confirmedCount !== undefined) this.occurrenceCounts.set(workflow.key, confirmedCount);
    } catch (error) {
      retry = true;
      this.workflow.getLogger(workflow.id).error('failed to trigger static schedule', error);
    } finally {
      if (active()) {
        // Re-read only committed counters after commit/rollback, including failed saves.
        try {
          current = await db.getRepository('workflows').findOne({
            useMaster: true,
            transaction: null,
            filter: { id: workflow.id, enabled: true, type: 'schedule', 'config.mode': SCHEDULE_MODE.STATIC },
          });
        } catch (error) {
          retry = true;
          current = workflow;
          this.workflow.getLogger(workflow.id).error('failed to reload static schedule', error);
        }
        if (current && active()) {
          if (retry) {
            this.schedule(current, time, true, 1000);
          } else if (current.config.repeat) {
            const nextTime = this.getNextTime(current, new Date(time), true);
            if (nextTime) this.schedule(current, nextTime);
          }
        }
      }
    }
  }

  on(workflow) {
    this.inspect([workflow]);
  }

  off(workflow) {
    this.cancellations.set(`${workflow.id}`, {});
    this.schedule(workflow, null, false);
  }
}
