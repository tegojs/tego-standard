import path from 'node:path';
import {
  Application,
  CreateOptions,
  InjectedPlugin,
  Logger,
  LoggerOptions,
  Op,
  Plugin,
  PluginOptions,
  Registry,
  Transactionable,
} from '@tego/server';

import { LRUCache } from 'lru-cache';
import type { Transaction, TransactionOptions } from 'sequelize';

import initActions from './actions';
import { EXECUTION_STATUS, JOB_STATUS } from './constants';
import { captureWorkflowDataOperationAuthority } from './data-operation-authority';
import {
  getWorkflowExecutionOrigin,
  markEventSourceWorkflowExecution,
  restoreWorkflowExecutionProvenance,
} from './execution-provenance';
import PluginWorkflowJSParseServer from './features/_deprecated-js-parse/plugin';
import PluginWorkflowJSONParseServer from './features/_deprecated-json-parse/plugin';
import type { WorkflowAggregateReadGuard } from './features/aggregate/AggregateInstruction';
import { PluginAggregate } from './features/aggregate/Plugin';
import { PluginDelay } from './features/delay/Plugin';
import { PluginDynamicCalculation } from './features/dynamic-calculation/Plugin';
import { PluginExitBranch } from './features/exit-branch';
import { PluginInterception } from './features/interception';
import { PluginLoop } from './features/loop/Plugin';
import type { WorkflowManualFormGuard } from './features/manual/ManualInstruction';
import { PluginManual } from './features/manual/Plugin';
import PluginWorkflowNoticeServer from './features/notice/plugin';
import { PluginOmniTrigger } from './features/omni-trigger';
import type { WorkflowOmniReadGuard } from './features/omni-trigger/CustomActionTrigger';
import { PluginParallel } from './features/parallel/Plugin';
import { PluginRequest } from './features/request/Plugin';
import { PluginResponse } from './features/response';
import PluginWorkflowDataMappingServer from './features/script/plugin';
import { PluginSql } from './features/sql/Plugin';
import { PluginTriggerInstruction } from './features/trigger-instruction/plugin';
import { PluginVariables } from './features/variables';
import initFunctions, { CustomFunction } from './functions';
import { Instruction, InstructionInterface } from './instructions';
import CalculationInstruction from './instructions/CalculationInstruction';
import ConditionInstruction from './instructions/ConditionInstruction';
import CreateInstruction from './instructions/CreateInstruction';
import DestroyInstruction, {
  type WorkflowDestroyResolver,
  type WorkflowDestroyTransactionOptionsResolver,
  type WorkflowDestroyTransactionPlanner,
} from './instructions/DestroyInstruction';
import EndInstruction from './instructions/EndInstruction';
import QueryInstruction, { type WorkflowQueryResolver } from './instructions/QueryInstruction';
import SelectInstruction from './instructions/SelectInstruction';
import UpdateInstruction from './instructions/UpdateInstruction';
import UpdateOrCreateInstruction, { type WorkflowUpdateOrCreateGuard } from './instructions/UpdateOrCreateInstruction';
import type {
  WorkflowCreateResolver,
  WorkflowUpdateResolver,
  WorkflowWriteTransactionPlanner,
} from './instructions/write-resolver';
import Processor from './Processor';
import { WorkflowRemoteCodeFetcher } from './services/remote-code-fetcher';
import Trigger from './triggers';
import CollectionTrigger, { type WorkflowCollectionReadGuard } from './triggers/CollectionTrigger';
import ScheduleTrigger from './triggers/ScheduleTrigger';
import type { ExecutionModel, JobModel, WorkflowModel } from './types';

type ID = number | string;

type Pending = [ExecutionModel, JobModel?, Transactionable?];

type CachedEvent = [WorkflowModel, any, { context?: any } & Transactionable];

const WORKFLOW_EXECUTION_CONTEXT_SNAPSHOT = Symbol('workflow-execution-context-snapshot');

export interface WorkflowPluginOptions extends PluginOptions {
  /** Server bootstrap only; selected executors own the complete write and response projection. */
  createResolver?: WorkflowCreateResolver;
  updateResolver?: WorkflowUpdateResolver;
  /** Server bootstrap only; veto unsupported upserts before attachment or business I/O. */
  updateOrCreateGuard?: WorkflowUpdateOrCreateGuard;
  /** Server bootstrap only; veto unadapted manual form writes before business I/O. */
  manualFormGuard?: WorkflowManualFormGuard;
  /** Target-only async planning for new node transactions; caller transactions remain unchanged. */
  createTransactionPlanner?: WorkflowWriteTransactionPlanner;
  updateTransactionPlanner?: WorkflowWriteTransactionPlanner;
  /** Server bootstrap only; selected executors own read authorization and querying. */
  queryResolver?: WorkflowQueryResolver;
  /** Explicit select-list execution, before the instruction extracts its summary. */
  selectResolver?: WorkflowQueryResolver;
  /** Server bootstrap only; veto unadapted aggregate reads before repository I/O. */
  aggregateGuard?: WorkflowAggregateReadGuard;
  /** Server bootstrap only; veto collection-event repository reads before business I/O. */
  collectionReadGuard?: WorkflowCollectionReadGuard;
  /** Server bootstrap only; veto workflows-resource Omni business reloads before repository I/O. */
  omniWorkflowReadGuard?: WorkflowOmniReadGuard;
  /** Server bootstrap only; selected executors own delete authorization and transactional writes. */
  destroyResolver?: WorkflowDestroyResolver;
  /** Server bootstrap only; plans new delete-node transaction settings without granting delete access. */
  destroyTransactionOptions?: WorkflowDestroyTransactionOptionsResolver;
  /** Server bootstrap only; asynchronously loads target policy before new transactions, mutually exclusive with sync options. */
  destroyTransactionPlanner?: WorkflowDestroyTransactionPlanner;
}

function extractTenantContext(context: any, options: any = {}) {
  const state = [options.context?.state, options.httpContext?.state].find(
    (item) => item?.currentTenantId !== null && item?.currentTenantId !== undefined,
  );
  if (state?.currentTenantId === null || state?.currentTenantId === undefined) {
    return null;
  }

  return {
    currentTenant: state.currentTenant ? { ...state.currentTenant } : state.currentTenant,
    currentTenantId: state.currentTenantId,
    currentTenantDescendantIds: [...(state.currentTenantDescendantIds || [])],
    currentTenancyMode: state.currentTenancyMode,
    currentLegacyDataTenantIds: [...(state.currentLegacyDataTenantIds || [])],
    workflowExcludeLegacyData: state.workflowExcludeLegacyData === true,
  };
}

function extractAuthContext(context: any, options: any = {}) {
  const state = [options.httpContext?.state, options.context?.state].find((item) => item?.currentRole);
  if (!state?.currentRole) {
    return null;
  }

  return {
    currentRole: state.currentRole,
    currentUserId: state.currentUser?.id,
  };
}

function snapshotWorkflowExecutionContext(context: any, options: any = {}) {
  return {
    ...options,
    [WORKFLOW_EXECUTION_CONTEXT_SNAPSHOT]: {
      tenantContext: extractTenantContext(context, options),
      authContext: extractAuthContext(context, options),
    },
  };
}

@InjectedPlugin({
  Services: [WorkflowRemoteCodeFetcher],
})
export default class PluginWorkflowServer extends Plugin {
  declare options: WorkflowPluginOptions;
  instructions: Registry<InstructionInterface> = new Registry();
  triggers: Registry<Trigger> = new Registry();
  functions: Registry<CustomFunction> = new Registry();
  enabledCache: Map<number, WorkflowModel> = new Map();

  private registrationChanges = new Map<string, object>();

  private registrationLifecycle = {};

  private ready = false;
  private executing: Promise<void> | null = null;
  private queueDiscoveryRetryTimer: ReturnType<typeof setTimeout> | null = null;

  private preparing: Promise<void> | null = null;
  private pending: Pending[] = [];
  private events: CachedEvent[] = [];
  private eventsCount = 0;

  private loggerCache: LRUCache<string, Logger>;
  private meter = null;

  constructor(app: Application, options?: WorkflowPluginOptions) {
    super(app, options);
    this.addFeature(PluginSql);
    this.addFeature(PluginRequest);
    this.addFeature(PluginParallel);
    this.addFeature(PluginManual);
    this.addFeature(PluginLoop);
    this.addFeature(PluginDynamicCalculation);
    this.addFeature(PluginDelay);
    this.addFeature(PluginAggregate);
    this.addFeature(PluginWorkflowJSONParseServer);
    this.addFeature(PluginWorkflowJSParseServer);
    this.addFeature(PluginWorkflowDataMappingServer);
    this.addFeature(PluginInterception);
    this.addFeature(PluginVariables);
    this.addFeature(PluginResponse);
    this.addFeature(PluginOmniTrigger);
    this.addFeature(PluginTriggerInstruction);
    this.addFeature(PluginWorkflowNoticeServer);
    this.addFeature(PluginExitBranch);
  }

  getLogger(workflowId: ID): Logger {
    const now = new Date();
    const date = `${now.getFullYear()}-${`0${now.getMonth() + 1}`.slice(-2)}-${`0${now.getDate()}`.slice(-2)}`;
    const key = `${date}-${workflowId}}`;
    if (this.loggerCache.has(key)) {
      return this.loggerCache.get(key);
    }

    const logger = this.createLogger({
      dirname: path.join('workflows', date),
      filename: `${workflowId}.log`,
      transports: process.env.APP_ENV !== 'production' ? ['console'] : ['file'],
    } as LoggerOptions);

    this.loggerCache.set(key, logger);

    return logger;
  }

  get isReady() {
    return this.ready;
  }

  isWorkflowSync(workflow: WorkflowModel) {
    const trigger = this.triggers.get(workflow.type);
    if (!trigger) {
      throw new Error(`invalid trigger type ${workflow.type} of workflow ${workflow.id}`);
    }
    return trigger.sync ?? workflow.sync;
  }

  private onBeforeSave = async (instance: WorkflowModel, options) => {
    const Model = <typeof WorkflowModel>instance.constructor;

    if (instance.enabled) {
      instance.set('current', true);
    } else if (!instance.current) {
      const count = await Model.count({
        where: {
          key: instance.key,
        },
        transaction: options.transaction,
      });
      if (!count) {
        instance.set('current', true);
      }
    }

    if (!instance.changed('enabled') || !instance.enabled) {
      return;
    }

    const previous = await Model.findOne({
      where: {
        key: instance.key,
        current: true,
        id: {
          [Op.ne]: instance.id,
        },
      },
      transaction: options.transaction,
    });

    if (previous) {
      // NOTE: set to `null` but not `false` will not violate the unique index
      await previous.update(
        { enabled: false, current: null },
        {
          transaction: options.transaction,
          hooks: false,
        },
      );

      this.toggle(previous, false);
    }
  };

  registerTrigger<T extends Trigger>(type: string, trigger: T | { new (p: Plugin): T }) {
    if (typeof trigger === 'function') {
      this.triggers.register(type, new trigger(this));
    } else if (trigger) {
      this.triggers.register(type, trigger);
    } else {
      throw new Error('invalid trigger type to register');
    }
  }

  registerInstruction(type: string, instruction: InstructionInterface | { new (p: Plugin): InstructionInterface }) {
    if (typeof instruction === 'function') {
      this.instructions.register(type, new instruction(this));
    } else if (instruction) {
      this.instructions.register(type, instruction);
    } else {
      throw new Error('invalid instruction type to register');
    }
  }

  private initTriggers<T extends Trigger>(more: { [key: string]: T | { new (p: Plugin): T } } = {}) {
    this.registerTrigger('collection', CollectionTrigger);
    this.registerTrigger('schedule', ScheduleTrigger);

    for (const [name, trigger] of Object.entries(more)) {
      this.registerTrigger(name, trigger);
    }
  }

  private initInstructions<T extends Instruction>(more: { [key: string]: T | { new (p: Plugin): T } } = {}) {
    this.registerInstruction('calculation', CalculationInstruction);
    this.registerInstruction('condition', ConditionInstruction);
    this.registerInstruction('end', EndInstruction);
    this.registerInstruction(
      'create',
      new CreateInstruction(this, this.options.createResolver, this.options.createTransactionPlanner),
    );
    this.registerInstruction('updateorcreate', new UpdateOrCreateInstruction(this, this.options.updateOrCreateGuard));
    this.registerInstruction(
      'destroy',
      new DestroyInstruction(
        this,
        this.options.destroyResolver,
        this.options.destroyTransactionOptions,
        this.options.destroyTransactionPlanner,
      ),
    );
    this.registerInstruction('query', new QueryInstruction(this, this.options.queryResolver));
    this.registerInstruction('select', new SelectInstruction(this, this.options.selectResolver));
    this.registerInstruction(
      'update',
      new UpdateInstruction(this, this.options.updateResolver, this.options.updateTransactionPlanner),
    );

    for (const [name, instruction] of Object.entries({ ...more })) {
      this.registerInstruction(name, instruction);
    }
  }

  async load() {
    const { db, options } = this;

    initActions(this);
    this.initTriggers(options.triggers);
    this.initInstructions(options.instructions);
    initFunctions(this, options.functions);

    this.loggerCache = new LRUCache({
      max: 20,
      updateAgeOnGet: true,
      dispose(logger) {
        (<Logger>logger).end();
      },
    });

    // this.meter = this.app.telemetry.metric.getMeter();
    // const counter = this.meter.createObservableGauge('workflow.events.counter');
    // counter.addCallback((result) => {
    //   result.observe(this.eventsCount);
    // });

    this.app.acl.registerSnippet({
      name: `pm.${this.name}.workflows`,
      actions: [
        'workflows:*',
        'workflows.nodes:*',
        'executions:list',
        'executions:get',
        'executions:cancel',
        'executions:retry',
        'flow_nodes:update',
        'flow_nodes:destroy',
        'flow_nodes:moveUp',
        'flow_nodes:moveDown',
        'flow_nodes:syncRemoteCode',
        'workflowCategories:*',
      ],
    });

    this.app.acl.registerSnippet({
      name: 'ui.*',
      actions: ['workflows:list'],
    });

    this.app.acl.allow('workflows', ['trigger', 'list'], 'loggedIn');
    // this.app.acl.allow('flow_nodes', ['moveUp', 'moveDown'], 'loggedIn');

    db.on('workflows.beforeSave', this.onBeforeSave);
    db.on('workflows.afterSave', (model: WorkflowModel) => this.toggle(model));
    db.on('workflows.afterDestroy', (model: WorkflowModel) => this.toggle(model, false));

    // [Life Cycle]:
    //   * load all workflows in db
    //   * add all hooks for enabled workflows
    //   * add hooks for create/update[enabled]/delete workflow to add/remove specific hooks
    this.app.on('beforeStart', async () => {
      const lifecycle = this.registrationLifecycle;
      const registrationChanges = new Map(this.registrationChanges);
      const collection = db.getCollection('workflows');
      const workflows = await collection.repository.find({
        useMaster: true,
        transaction: null,
        filter: { enabled: true },
      });
      if (this.registrationLifecycle !== lifecycle) return;

      workflows.forEach((workflow: WorkflowModel) => {
        if (this.registrationChanges.get(`${workflow.id}`) === registrationChanges.get(`${workflow.id}`)) {
          this.toggle(workflow);
        }
      });
    });

    this.app.on('afterStart', () => {
      this.app.setMaintainingMessage('check for not started executions');
      this.ready = true;
      // check for not started executions
      this.dispatch();
    });

    this.app.on('beforeStop', async () => {
      this.registrationLifecycle = {};
      for (const workflow of Array.from(this.enabledCache.values())) {
        this.toggle(workflow, false);
      }

      this.ready = false;
      if (this.queueDiscoveryRetryTimer) {
        clearTimeout(this.queueDiscoveryRetryTimer);
        this.queueDiscoveryRetryTimer = null;
      }
      await this.drainQueuedEvents();
      if (this.executing) {
        await this.executing;
      }
    });

    this.db.on('webhooks.afterCreate', this.removeWebhooksCache.bind(this));
    this.db.on('webhooks.afterUpdate', this.removeWebhooksCache.bind(this));
    this.db.on('webhooks.afterDestroy', this.removeWebhooksCache.bind(this));
  }

  async removeWebhooksCache() {
    this.app.cache.del('webhooks');
  }

  toggle(workflow: WorkflowModel, enable?: boolean) {
    this.registrationChanges.set(`${workflow.id}`, {});
    const type = workflow.get('type');
    const trigger = this.triggers.get(type);
    if (!trigger) {
      this.getLogger(workflow.id).error(`trigger type ${workflow.type} of workflow ${workflow.id} is not implemented`);
      return;
    }
    const prev = workflow.previous();
    const previousTrigger = prev.type ? this.triggers.get(prev.type) : trigger;
    const previousWorkflow = prev.config || prev.type ? { ...workflow.get(), ...prev } : workflow;
    if (enable ?? workflow.get('enabled')) {
      // NOTE: remove the previous registration if its type or config changed.
      if (prev.config || prev.type) {
        previousTrigger?.off(previousWorkflow);
      }
      trigger.on(workflow);
      this.enabledCache.set(workflow.id, workflow);
    } else {
      previousTrigger?.off(previousWorkflow);
      this.enabledCache.delete(workflow.id);
    }
  }

  public trigger(
    workflow: WorkflowModel,
    context: object,
    options: { [key: string]: any } & Transactionable = {},
  ): void | Promise<Processor | null> {
    const logger = this.getLogger(workflow.id);
    if (!this.ready) {
      logger.warn(`app is not ready, event of workflow ${workflow.id} will be ignored`);
      logger.debug(`ignored event data:`, context);
      return;
    }
    // `null` means not to trigger
    if (context == null) {
      logger.warn(`workflow ${workflow.id} event data context is null, event will be ignored`);
      return;
    }

    // Capture request identity before asynchronous event preparation can observe later state changes. / 在异步事件准备前保存请求身份，避免后续状态变化影响执行归属。
    options = snapshotWorkflowExecutionContext(context, options);

    if (this.isWorkflowSync(workflow)) {
      return this.triggerSync(workflow, context, options);
    }

    const { transaction, ...rest } = options;
    this.events.push([workflow, context, rest]);
    this.eventsCount = this.events.length;

    logger.info(`new event triggered, now events: ${this.events.length}`);
    logger.debug(`event data:`, { context });

    if (this.events.length > 1) {
      return;
    }

    // NOTE: no await for quick return
    setTimeout(this.prepare);
  }

  public triggerFromEventSource(
    workflow: WorkflowModel,
    context: object,
    options: { [key: string]: any } & Transactionable = {},
  ): void | Promise<Processor | null> {
    return this.trigger(workflow, context, markEventSourceWorkflowExecution(options));
  }

  /** Persist every tenant delivery and its occurrence counter before dispatching any work. */
  public async withScheduledExecutionTransaction(
    callback: (
      transaction: Transaction,
      enqueue: (
        workflow: WorkflowModel,
        context: object,
        options?: { [key: string]: any } & Transactionable,
      ) => Promise<ExecutionModel | null>,
    ) => Promise<void>,
    dispatchAfter = true,
  ): Promise<void> {
    while (this.preparing) await this.preparing;
    if (!this.ready) throw new Error('Workflow plugin is not ready for scheduled execution');
    const preparing = Promise.resolve().then(async () => {
      if (this.db.options.dialect === 'sqlite' && this.executing) await this.executing;
      await this.db.sequelize.transaction(async (transaction) => {
        await callback(transaction, (workflow, context, options = {}) =>
          this.createExecution(workflow, context, {
            ...snapshotWorkflowExecutionContext(context, options),
            transaction,
          }),
        );
      });
    });
    // Queue/stop waiters observe completion; the occurrence caller handles failure.
    this.preparing = preparing.catch(() => {});
    try {
      await preparing;
    } finally {
      this.preparing = null;
      if (dispatchAfter) this.dispatch();
    }
  }

  private async triggerSync(
    workflow: WorkflowModel,
    context: object,
    options: { [key: string]: any } & Transactionable = {},
  ): Promise<Processor | null> {
    let execution;
    try {
      execution = await this.createExecution(workflow, context, options);
    } catch (err) {
      this.getLogger(workflow.id).error(`creating execution failed: ${err.message}`, err);
      return null;
    }

    try {
      return this.process(execution, null, options);
    } catch (err) {
      this.getLogger(execution.workflowId).error(`execution (${execution.id}) error: ${err.message}`, err);
    }
    return null;
  }

  public async resume(job: JobModel) {
    job.execution = await job.getExecution({ useMaster: true, transaction: null });
    this.getLogger(job.execution.workflowId).info(
      `execution (${job.execution.id}) resuming from job (${job.id}) added to pending list`,
    );
    this.pending.push([job.execution, job]);
    this.dispatch();
  }

  public createProcessor(execution: ExecutionModel, options = {}): Processor {
    const executionOptions = restoreWorkflowExecutionProvenance(execution, options);
    return new Processor(execution, { ...executionOptions, plugin: this });
  }

  /** Use the installed plugin instance so loaders cannot create a separate authority registry. */
  public captureDataOperationAuthority(request: unknown) {
    return captureWorkflowDataOperationAuthority(request, this);
  }

  private async createExecution(workflow: WorkflowModel, context, options): Promise<ExecutionModel | null> {
    const { transaction = await this.db.sequelize.transaction() } = options;
    const sameTransaction = options.transaction === transaction;
    const trigger = this.triggers.get(workflow.type);
    let execution;
    try {
      const valid = await trigger.validateEvent(workflow, context, { ...options, transaction });
      if (!valid) {
        if (!sameTransaction) {
          await transaction.commit();
        }
        return null;
      }

      const contextSnapshot = options[WORKFLOW_EXECUTION_CONTEXT_SNAPSHOT];
      const tenantContext = contextSnapshot ? contextSnapshot.tenantContext : extractTenantContext(context, options);
      const authContext = contextSnapshot ? contextSnapshot.authContext : extractAuthContext(context, options);
      const executionOrigin = getWorkflowExecutionOrigin(options);
      const executionOptions: CreateOptions = {
        transaction,
        // Context fields may replace explicit values during beforeCreate.
        context: {
          ...options.httpContext,
          ...options.context,
          state: {
            ...options.httpContext?.state,
            ...options.context?.state,
            ...tenantContext,
            currentTenant: tenantContext
              ? { ...tenantContext.currentTenant, id: tenantContext.currentTenantId }
              : undefined,
          },
        },
      };
      execution = await workflow.createExecution(
        {
          context,
          key: workflow.key,
          status: EXECUTION_STATUS.QUEUEING,
          tenantId: tenantContext?.currentTenantId,
          tenantContext,
          authContext,
          executionOrigin,
          parentNode: options.parentNode || null,
          parentId: options.parent ? options.parent.id : null,
        },
        executionOptions,
      );

      this.getLogger(workflow.id).info(`execution of workflow ${workflow.id} created as ${execution.id}`);

      await workflow.increment(['executed', 'allExecuted'], { transaction });
      // NOTE: https://sequelize.org/api/v6/class/src/model.js~model#instance-method-increment
      if (this.db.options.dialect !== 'postgres') {
        await workflow.reload({ transaction });
      }

      await (<typeof WorkflowModel>workflow.constructor).update(
        {
          allExecuted: workflow.allExecuted,
        },
        {
          where: {
            key: workflow.key,
          },
          transaction,
        },
      );

      if (workflow.type === 'schedule') {
        // Current writes are known executions, not missed static occurrences. Keep
        // their watermark even when execution retention removes the individual rows.
        const versions = await (<typeof WorkflowModel>workflow.constructor).findAll({
          where: { key: workflow.key },
          transaction,
          lock: transaction.LOCK.UPDATE,
        });
        const allExecutedByVersion = Object.fromEntries(
          versions.map((version) => [String(version.id), workflow.allExecuted]),
        );
        for (const version of versions) {
          const state = version.options?.staticSchedule;
          if (!state?.allExecutedByVersion) continue;
          // Preserve any genuinely unaccounted older-scheduler usage before advancing.
          const legacyCount = Math.max(
            0,
            ...versions.map((item) => {
              const previous = state.allExecutedByVersion[String(item.id)];
              return previous === undefined ? 0 : Number(workflow.allExecuted || 0) - 1 - Number(previous || 0);
            }),
          );
          await version.update(
            {
              options: {
                ...version.options,
                staticSchedule: {
                  ...state,
                  count: Number(state.count || 0) + legacyCount,
                  allExecutedByVersion,
                },
              },
            },
            { transaction, hooks: false, silent: true },
          );
        }
      }

      if (!sameTransaction) {
        await transaction.commit();
      }
    } catch (err) {
      if (!sameTransaction && !transaction.finished) {
        await transaction.rollback();
      }
      throw err;
    }

    execution.workflow = workflow;

    return execution;
  }

  private async drainQueuedEvents() {
    while (this.preparing) {
      await this.preparing;
    }

    while (this.events.length) {
      await this.prepare();
      while (this.preparing) {
        await this.preparing;
      }
    }
  }

  private prepare = () => {
    if (this.preparing) {
      return this.preparing;
    }

    this.preparing = Promise.resolve().then(async () => {
      try {
        if (this.executing && this.db.options.dialect === 'sqlite') {
          await this.executing;
        }

        while (this.events.length) {
          const event = this.events.shift();
          this.eventsCount = this.events.length;
          const logger = this.getLogger(event[0].id);
          logger.info(`preparing execution for event`);

          try {
            const execution = await this.createExecution(...event);
            // NOTE: cache first execution for most cases
            if (execution && !this.executing && !this.pending.length) {
              this.pending.push([execution, undefined, event[2]]);
            }
          } catch (err) {
            logger.error(`failed to create execution: ${err.message}`, err);
          }
        }
      } finally {
        this.preparing = null;
      }
      this.dispatch();
    });

    return this.preparing;
  };

  private scheduleQueueDiscoveryRetry() {
    if (!this.ready || this.queueDiscoveryRetryTimer) return;
    this.queueDiscoveryRetryTimer = setTimeout(() => {
      this.queueDiscoveryRetryTimer = null;
      this.dispatch();
    }, 1000);
  }

  private dispatch() {
    if (this.preparing) {
      return this.preparing;
    }

    if (!this.ready) {
      this.getLogger('dispatcher').warn(`app is not ready, new dispatching will be ignored`);
      return;
    }

    if (this.executing) {
      this.getLogger('dispatcher').warn(`workflow executing is not finished, new dispatching will be ignored`);
      return;
    }

    if (this.events.length) {
      return this.prepare();
    }

    this.executing = (async () => {
      let next: Pending | null = null;
      // resuming has high priority
      if (this.pending.length) {
        next = this.pending.shift() as Pending;
        this.getLogger(next[0].workflowId).info(`pending execution (${next[0].id}) ready to process`);
      } else {
        let execution: ExecutionModel;
        try {
          execution = (await this.db.getRepository('executions').findOne({
            useMaster: true,
            transaction: null,
            filter: {
              status: EXECUTION_STATUS.QUEUEING,
              'workflow.enabled': true,
              'workflow.id': {
                [Op.not]: null,
              },
            },
            appends: ['workflow'],
            sort: 'createdAt',
          })) as ExecutionModel;
        } catch (error) {
          this.getLogger('dispatcher').error('failed to discover queued workflow executions', error);
          this.executing = null;
          this.scheduleQueueDiscoveryRetry();
          return;
        }
        if (execution) {
          this.getLogger(execution.workflowId).info(`execution (${execution.id}) fetched from db`);
          next = [execution];
        }
      }
      if (next) {
        try {
          await this.process(...next);
        } catch (error) {
          this.getLogger(next[0].workflowId).error('failed to process queued workflow execution', error);
          this.executing = null;
          return;
        }
      }

      this.executing = null;

      if (next || this.events.length || this.pending.length) {
        this.dispatch();
      }
    })();
  }

  private async process(execution: ExecutionModel, job?: JobModel, options: Transactionable = {}): Promise<Processor> {
    if (execution.status === EXECUTION_STATUS.QUEUEING) {
      await execution.update({ status: EXECUTION_STATUS.STARTED }, { transaction: options.transaction });
    }
    const logger = this.getLogger(execution.workflowId);
    const processor = this.createProcessor(execution, options);

    logger.info(`execution (${execution.id}) ${job ? 'resuming' : 'starting'}...`);

    // this.emit('beforeProcess', processor);

    try {
      await (job ? processor.resume(job) : processor.start());
      logger.info(`execution (${execution.id}) finished with status: ${execution.status}`, { execution });
      let shouldDeleteExecution = false;
      if (execution.status !== 0) {
        const executionDuration = execution.updatedAt.getTime() - execution.createdAt.getTime();
        await execution.update({ executionCost: executionDuration }, { transaction: options.transaction });
        const deleteOnStatus = (execution as any).workflow?.options?.deleteExecutionOnStatus;
        shouldDeleteExecution = Array.isArray(deleteOnStatus) && deleteOnStatus.includes(execution.status);
      }
      if (execution.status && execution.parentNode) {
        // 根据parentId找到parent
        const { database } = <typeof ExecutionModel>execution.constructor;
        const { model } = database.getCollection('executions');
        const parent = (await model.findByPk(execution.parentId, {
          ...options,
          useMaster: true,
          transaction: options.transaction ?? null,
        })) as ExecutionModel;
        const jobs = await parent.getJobs({ useMaster: true, transaction: options.transaction ?? null });
        const job = jobs.find((v) => v.status === JOB_STATUS.PENDING && v.nodeId === execution.parentNode);
        if (job) {
          job.execution = parent;
          const lastSavedJob = processor.lastSavedJob;
          // 为了防止没有返回值导致错误, 取默认输入值
          job.set({
            status: execution.status,
            result: lastSavedJob?.result ?? execution.context,
          });
          await this.resume(job);
        } else {
          logger.error(`execution (${execution.id}) error: parent job not found`);
        }
      }
      if (shouldDeleteExecution) {
        await (execution as any).destroy({ transaction: options.transaction });
        return processor;
      }
    } catch (err) {
      logger.error(`execution (${execution.id}) error: ${err.message}`, err);
      // Only the caller can roll back its transaction after a fatal persistence failure.
      if (options.transaction) throw err;
    }

    // this.emit('afterProcess', processor);

    return processor;
  }

  useDataSourceTransaction(
    dataSourceName = 'main',
    transaction,
    create = false,
    options?: Pick<TransactionOptions, 'type' | 'isolationLevel'>,
  ) {
    // @ts-ignore
    const { db } = this.app.dataSourceManager.dataSources.get(dataSourceName).collectionManager;
    if (!db) {
      return;
    }
    if (db.sequelize === transaction?.sequelize) {
      return transaction;
    }
    if (create) {
      // Server callers may request stronger isolation; inherited transactions remain untouched.
      return options === undefined
        ? db.sequelize.transaction()
        : db.sequelize.transaction({
            ...(options.type === undefined ? {} : { type: options.type }),
            ...(options.isolationLevel === undefined ? {} : { isolationLevel: options.isolationLevel }),
          });
    }
  }
}
