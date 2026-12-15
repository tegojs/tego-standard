import parser from 'cron-parser';

import { getWorkflowTenantContexts } from '../../helpers/tenant-context';
import type Plugin from '../../Plugin';
import { parseDateWithoutMs, SCHEDULE_MODE } from './utils';

const MAX_SAFE_INTERVAL = 2147483647;

export default class StaticScheduleTrigger {
  private timers: Map<string, NodeJS.Timeout | null> = new Map();

  private cancellations = new Map<string, object>();

  private lifecycle = {};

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
      this.schedule(workflow, nextTime, nextTime >= now.getTime());
    });
  }

  getNextTime({ config, allExecuted }, currentDate, nextSecond = false) {
    if (config.limit && allExecuted >= config.limit) {
      return null;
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

  schedule(workflow, nextTime, toggle = true) {
    if (toggle) {
      const key = `${workflow.id}@${nextTime}`;
      if (!this.timers.has(key)) {
        const interval = Math.max(nextTime - Date.now(), 0);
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

  async trigger(workflow, time) {
    const repeatFrom = new Date(Math.max(Date.now(), new Date(time).getTime()));
    this.timers.delete(`${workflow.id}@${time}`);

    const cancellation = this.cancellations.get(`${workflow.id}`);
    const lifecycle = this.lifecycle;
    const current = await this.workflow.app.db.getRepository('workflows').findOne({
      useMaster: true,
      transaction: null,
      filter: { id: workflow.id, enabled: true, type: 'schedule', 'config.mode': SCHEDULE_MODE.STATIC },
    });
    if (!current || this.lifecycle !== lifecycle || this.cancellations.get(`${workflow.id}`) !== cancellation) {
      return;
    }
    if (this.getNextTime(current, new Date(time - 1)) !== time) {
      return;
    }

    const tenantContexts = await getWorkflowTenantContexts(
      this.workflow.app.db,
      this.workflow.app.dataSourceManager,
      current,
    );
    if (this.lifecycle !== lifecycle || this.cancellations.get(`${workflow.id}`) !== cancellation) {
      return;
    }

    for (const context of tenantContexts) {
      if (this.lifecycle !== lifecycle || this.cancellations.get(`${workflow.id}`) !== cancellation) {
        return;
      }
      const event = { date: new Date(time), ...(context ? { state: context.state } : {}) };
      try {
        await this.workflow.trigger(current, event, { context });
      } catch (error) {
        this.workflow
          .getLogger(workflow.id)
          .error(
            `failed to trigger static schedule for tenant [${context?.state?.currentTenantId ?? 'shared'}]`,
            error,
          );
      }
    }

    if (!current.config.repeat || (current.config.limit && current.allExecuted >= current.config.limit - 1)) {
      return;
    }

    const nextTime = this.getNextTime(current, repeatFrom, true);
    if (nextTime) {
      this.schedule(current, nextTime);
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
