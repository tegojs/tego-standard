import {
  EXECUTION_STATUS,
  getWorkflowTenantContexts,
  Processor,
  type PluginWorkflow,
} from '@tachybase/module-workflow';
import { App, Application, Database, Db, Inject, InjectLog, Logger, Service } from '@tego/server';

import parser from 'cron-parser';

import { DATABASE_CRON_JOBS, SCHEDULE_MODE } from '../../constants';
import { CronJobModel } from '../model/CronJobModel';
import { parseDateWithoutMs } from '../utils';
import { CRON_JOB_LOCK_TTL, CronJobLock } from './CronJobLock';

const MAX_SAFE_INTERVAL = 2147483647;
const RECOVERY_INTERVAL = 5000;

function isSuccessfulProcess(process: Processor | null | void, acceptedAsync: boolean) {
  // Async trigger returns void after accepting an event; this counts dispatches, not eventual outcomes.
  if (process === undefined) {
    return acceptedAsync;
  }
  if (process === null) {
    return false;
  }
  const processor = process as Processor;
  return processor.execution?.status === EXECUTION_STATUS.QUEUEING || processor.execution?.status >= 0;
}

@Service()
export class StaticScheduleTrigger {
  private static readonly inspectFields = [
    'startsOn',
    'mode',
    'endsOn',
    'repeat',
    'limit',
    'enabled',
    'limitExecuted',
    'workflowKey',
  ];
  @App()
  private app: Application;

  @Db()
  private readonly db: Database;

  @InjectLog()
  private readonly logger: Logger;

  @Inject(() => CronJobLock)
  private readonly cronJobLock: CronJobLock;

  private timers: Map<string, NodeJS.Timeout | null> = new Map();
  private lifecycle = {};
  private cancellations = new Map<string, object>();
  private recoveryTimer?: NodeJS.Timeout;
  private recovering?: Promise<Set<string>>;

  async load() {
    this.app.on('afterStart', async (app) => {
      const lifecycle = this.lifecycle;
      const cancellations = new Map(this.cancellations);
      const cronJobs = await app.db.getRepository('cronJobs').find({
        filter: { mode: SCHEDULE_MODE.STATIC, enabled: true },
        useMaster: true,
        transaction: null,
      });
      if (lifecycle !== this.lifecycle) return;
      clearInterval(this.recoveryTimer);
      this.recoveryTimer = setInterval(() => {
        this.recoverPending().catch((error) => this.logger.error('failed to recover cron occurrences', error));
      }, RECOVERY_INTERVAL);
      this.recoveryTimer.unref();
      const pending = await this.recoverPending();
      if (lifecycle !== this.lifecycle) return;
      this.inspect(
        cronJobs.filter(
          (cronJob) =>
            !pending.has(String(cronJob.id)) &&
            cancellations.get(String(cronJob.id)) === this.cancellations.get(String(cronJob.id)),
        ),
      );
    });

    this.app.on('beforeStop', () => {
      this.lifecycle = {};
      this.recovering = undefined;
      clearInterval(this.recoveryTimer);
      this.cancellations.clear();
      for (const timer of this.timers.values()) {
        clearInterval(timer);
      }
      this.timers.clear();
    });

    this.db.on(`${DATABASE_CRON_JOBS}.beforeSave`, async (cronjob: CronJobModel, options) => {
      // 仅监听部分字段变化
      let changed = false;
      for (const field of options.fields) {
        if (StaticScheduleTrigger.inspectFields.includes(field)) {
          changed = true;
          break;
        }
      }
      if (!changed) {
        return;
      }
      this.off(cronjob);
      if (cronjob.id != null) {
        await this.db.getRepository('cronJobOccurrences').destroy({
          filter: { cronJobId: cronjob.id },
          transaction: options.transaction,
        });
      }
    });

    this.db.on(`${DATABASE_CRON_JOBS}.afterSave`, async (cronjob: CronJobModel, options) => {
      // 仅监听部分字段变化
      let changed = false;
      for (const field of options.fields) {
        if (StaticScheduleTrigger.inspectFields.includes(field)) {
          changed = true;
          break;
        }
      }
      if (!changed) {
        return;
      }
      if (cronjob.get('enabled')) {
        this.on(cronjob);
      }
    });

    this.db.on(`${DATABASE_CRON_JOBS}.afterDestroy`, async (cronjob, options) => {
      this.off(cronjob);
      await this.db.getRepository('cronJobOccurrences').destroy({
        filter: { cronJobId: cronjob.id },
        transaction: options.transaction,
      });
    });

    this.app.resourcer.use(
      async (ctx, next) => {
        const { resourceName, actionName } = ctx.action;
        await next();
        if (resourceName === 'cronJobs' && actionName === 'list') {
          const rows = (Array.isArray(ctx.body) ? ctx.body : ctx.body.rows) as CronJobModel[];
          rows.forEach((cronJob) => {
            if (!cronJob.enabled) {
              return;
            }
            const nextTime = this.getNextTime(cronJob, new Date());
            if (nextTime) {
              cronJob.nextTime = new Date(nextTime);
            }
          });
        }
      },
      { tag: 'addNextTimeToCronJobs' },
    );
  }

  private recoverPending(): Promise<Set<string>> {
    if (this.recovering) return this.recovering;
    const lifecycle = this.lifecycle;
    const recovering = (async () => {
      const pending = await this.db
        .getRepository('cronJobOccurrences')
        .find({ filter: { cancelled: false }, useMaster: true, transaction: null });
      const ids = new Set<string>();
      for (const occurrence of pending) {
        const cancellation = this.cancellations.get(String(occurrence.cronJobId));
        const cronJob = await this.db.getRepository(DATABASE_CRON_JOBS).findOne({
          filterByTk: occurrence.cronJobId,
          useMaster: true,
          transaction: null,
        });
        if (lifecycle !== this.lifecycle) break;
        if (cancellation !== this.cancellations.get(String(occurrence.cronJobId))) continue;
        if (!cronJob?.enabled || cronJob.workflowKey !== occurrence.workflowKey) {
          await occurrence.destroy();
          continue;
        }
        ids.add(String(occurrence.cronJobId));
        this.schedule(cronJob, Number(occurrence.time), true, 1000, occurrence.workflowKey, true);
      }
      return ids;
    })();
    this.recovering = recovering;
    return recovering.finally(() => {
      if (this.recovering === recovering) this.recovering = undefined;
    });
  }

  inspect(cronJobs: CronJobModel[]) {
    const now = new Date();

    cronJobs.forEach((cronJob) => {
      const nextTime = this.getNextTime(cronJob, now);
      if (nextTime) {
        this.logger.info(
          `cronJobs [${cronJob.id}] caching scheduled workflow [${cronJob.workflowKey}] will run at: ${new Date(nextTime).toISOString()}`,
        );
      } else {
        this.logger.info(`cronJobs [${cronJob.id}] workflow [${cronJob.workflowKey}] will not be scheduled`);
      }
      this.schedule(cronJob, nextTime, nextTime >= now.getTime());
    });
  }

  getNextTime(cronJob: CronJobModel, currentDate: Date, nextSecond = false) {
    if (cronJob.limit && cronJob.limitExecuted >= cronJob.limit) {
      return null;
    }
    if (!cronJob.startsOn) {
      return null;
    }
    currentDate.setMilliseconds(nextSecond ? 1000 : 0);
    const timestamp = currentDate.getTime();
    const startTime = parseDateWithoutMs(cronJob.startsOn);
    if (startTime > timestamp) {
      return startTime;
    }
    if (cronJob.repeat) {
      const endTime = cronJob.endsOn ? parseDateWithoutMs(cronJob.endsOn) : null;
      if (endTime && endTime < timestamp) {
        return null;
      }
      if (cronJob.repeat && isNaN(+cronJob.repeat)) {
        const interval = parser.parseExpression(cronJob.repeat, { currentDate });
        const next = interval.next().getTime();
        return endTime != null && next > endTime ? null : next;
      } else if (!isNaN(+cronJob.repeat)) {
        const repeat = +cronJob.repeat;
        const next = timestamp + repeat - ((timestamp - startTime) % repeat);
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

  schedule(
    cronJob: CronJobModel,
    nextTime: number,
    toggle = true,
    retryDelay = 0,
    expectedWorkflowKey = cronJob.workflowKey,
    requiresHandoff = false,
  ) {
    if (toggle) {
      const key = `${cronJob.id}@${nextTime}`;
      if (!this.timers.has(key)) {
        const interval = Math.max(nextTime - Date.now(), retryDelay);
        if (interval > MAX_SAFE_INTERVAL) {
          this.timers.set(
            key,
            setTimeout(() => {
              this.timers.delete(key);
              this.schedule(cronJob, nextTime, true, 0, expectedWorkflowKey, requiresHandoff);
            }, MAX_SAFE_INTERVAL),
          );
        } else {
          this.timers.set(
            key,
            setTimeout(() => this.trigger(cronJob.id, nextTime, expectedWorkflowKey, requiresHandoff), interval),
          );
        }
      }
    } else {
      for (const [key, timer] of this.timers.entries()) {
        if (key.startsWith(`${cronJob.id}@`)) {
          clearTimeout(timer);
          this.timers.delete(key);
        }
      }
    }
  }

  async trigger(cronJobId: number, time: number, expectedWorkflowKey?: string, requiresHandoff = false) {
    const eventKey = `${cronJobId}@${time}`;
    const timer = this.timers.get(eventKey);
    const retireTimer = () => {
      if (this.timers.get(eventKey) === timer) this.timers.delete(eventKey);
    };
    const lifecycle = this.lifecycle;
    const cancellation = this.cancellations.get(`${cronJobId}`);
    const isCurrent = () => lifecycle === this.lifecycle && cancellation === this.cancellations.get(`${cronJobId}`);
    let lockAcquired = false;
    let retryCronJob: CronJobModel | undefined;
    let retryWorkflowKey: string | undefined;

    try {
      // 尝试获取分布式锁，防止多节点重复执行
      lockAcquired = await this.cronJobLock.acquire(cronJobId, time);
      if (!isCurrent()) return;
      if (!lockAcquired) {
        this.logger.info(
          `cronJobs [${cronJobId}] skipped: lock not acquired (another node is executing this job at ${new Date(time).toISOString()})`,
        );
        retireTimer();
        return;
      }

      const cronJob = (await this.db
        .getRepository(DATABASE_CRON_JOBS)
        .findOne({ filterByTk: cronJobId, useMaster: true, transaction: null })) as CronJobModel;
      if (!isCurrent()) return;

      const occurrences = this.db.getRepository('cronJobOccurrences');
      if (!cronJob || !cronJob.enabled) {
        await occurrences.destroy({ filterByTk: eventKey });
        this.logger.warn(`Scheduled cron job ${cronJobId} is missing or disabled`);
        retireTimer();
        return;
      }
      if (expectedWorkflowKey !== undefined && cronJob.workflowKey !== expectedWorkflowKey) {
        await occurrences.destroy({ filter: { id: eventKey, workflowKey: expectedWorkflowKey } });
        this.logger.info(`cronJobs [${cronJobId}] skipped: workflow binding changed before execution`);
        retireTimer();
        return;
      }

      retireTimer();

      // TODO: 保存pluginWorkflow
      const pluginWorkflow = this.app.pm.get('workflow') as PluginWorkflow;

      let occurrence = await occurrences.findOne({ filterByTk: eventKey, useMaster: true, transaction: null });
      // A recovered timer may outlive the handoff another node completed/cancelled.
      // Ordinary explicit retries retain their original behavior.
      if (requiresHandoff && !occurrence) return;
      if (occurrence?.cancelled) return;
      if (occurrence && occurrence.workflowKey !== cronJob.workflowKey) {
        await occurrences.destroy({ filterByTk: eventKey });
        return;
      }
      const workflow = await this.db.getRepository('workflows').findOne({
        filter: { key: cronJob.workflowKey, enabled: true, ...(occurrence ? { id: occurrence.workflowId } : {}) },
        useMaster: true,
        transaction: null,
      });
      if (!isCurrent()) return;
      if (!workflow) {
        if (occurrence) {
          this.logger.warn(`cronJobs [${cronJobId}] cancelled occurrence: workflow version is no longer enabled`);
          await occurrence.update({ cancelled: true });
          this.scheduleNextIfNeeded(cronJob);
        }
        return;
      }
      if (!occurrence) {
        occurrence = await occurrences.create({
          values: {
            id: eventKey,
            cronJobId,
            time,
            workflowKey: cronJob.workflowKey,
            workflowId: workflow.id,
          },
        });
      }
      if (!isCurrent()) return;

      let error = null;
      const successes: boolean[] = [];
      let cancelled = false;
      let retryOccurrence = false;
      try {
        const tenantContexts = (
          await getWorkflowTenantContexts(this.db, this.app.dataSourceManager, workflow).catch((e) => {
            retryOccurrence = true;
            throw e;
          })
        ).map((context) =>
          // Each enabled tenant gets its own cron execution, so descendant scopes would overlap.
          context?.state ? { ...context, state: { ...context.state, currentTenantDescendantIds: [] } } : context,
        );
        if (!isCurrent()) {
          cancelled = true;
          return;
        }
        await occurrences.destroy({ filterByTk: eventKey });
        if (!isCurrent()) {
          cancelled = true;
          return;
        }
        for (const context of tenantContexts) {
          if (!isCurrent()) break;
          const tenantId = context?.state?.currentTenantId;
          const tenantEventKey = tenantId == null ? eventKey : `${eventKey}@${tenantId}`;
          try {
            const acceptedAsync = pluginWorkflow.isReady && !pluginWorkflow.isWorkflowSync(workflow);
            const process = await pluginWorkflow.trigger(
              workflow,
              { date: new Date(time), state: context?.state },
              { context, eventKey: tenantEventKey },
            );
            successes.push(isSuccessfulProcess(process, acceptedAsync));
          } catch (e) {
            error = error || e;
            this.logger.error(
              `cronJobs [${cronJob.id}] workflow [${cronJob.workflowKey}] tenant [${tenantId}] failed: ${e.message}`,
            );
          }
        }
      } catch (e) {
        cancelled = !isCurrent();
        error = e;
        this.logger.error(`cronJobs [${cronJob.id}] workflow [${cronJob.workflowKey}] failed: ${e.message}`);
      } finally {
        if (!cancelled) {
          if (retryOccurrence) {
            retryCronJob = cronJob;
            retryWorkflowKey = expectedWorkflowKey ?? cronJob.workflowKey;
          } else {
            const allProcessesSucceeded = successes.length > 0 && successes.every(Boolean);
            if (!error && allProcessesSucceeded) {
              await cronJob.increment(['limitExecuted', 'allExecuted', 'successExecuted']);
              await cronJob.update({
                lastTime: new Date(time),
              });
            } else {
              await cronJob.increment(['limitExecuted', 'allExecuted']);
              await cronJob.update({
                lastTime: new Date(time),
              });
            }
            if (isCurrent()) this.scheduleNextIfNeeded(cronJob);
          }
        }
      }
    } catch (e) {
      this.logger.error(`cronJobs [${cronJobId}] failed: ${e?.message ?? String(e)}`);
    } finally {
      if (lockAcquired) {
        retireTimer();
        const released = await this.cronJobLock.release(cronJobId, time);
        if (retryCronJob && retryWorkflowKey !== undefined && isCurrent()) {
          this.schedule(
            retryCronJob,
            time,
            true,
            released === false ? CRON_JOB_LOCK_TTL + 1000 : 1000,
            retryWorkflowKey,
            true,
          );
        }
      } else if (retryCronJob && retryWorkflowKey !== undefined && isCurrent()) {
        this.schedule(retryCronJob, time, true, 1000, retryWorkflowKey, true);
      }
    }
  }

  /**
   * 如果需要，调度下一次执行
   */
  private scheduleNextIfNeeded(cronJob: CronJobModel) {
    if (!cronJob) {
      return;
    }
    if (!cronJob.repeat || (cronJob.limit && cronJob.limitExecuted >= cronJob.limit)) {
      return;
    }

    const nextTime = this.getNextTime(cronJob, new Date(), true);
    if (nextTime) {
      this.schedule(cronJob, nextTime);
    }
  }

  on(cronJob: CronJobModel) {
    this.inspect([cronJob]);
  }

  off(cronJob: CronJobModel) {
    this.cancellations.set(`${cronJob.id}`, {});
    this.schedule(cronJob, null, false);
  }
}
