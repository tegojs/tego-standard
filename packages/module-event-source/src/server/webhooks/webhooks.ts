import { PluginWorkflow, Processor } from '@tachybase/module-workflow';
import { ActionParams, Application, Context, ICollection, IField } from '@tego/server';

import dayjs from 'dayjs';
import lodash from 'lodash';

import { EVENT_SOURCE_COLLECTION } from '../constants';
import { evalSimulate } from '../utils/eval-simulate';

export interface ResourceChangedReadRequest {
  readonly dataSourceName: string;
  readonly collectionName: string;
  readonly collection: ICollection;
  readonly params: object;
  readonly context: object;
}

/** Explicit refusal-only hook for getChanged reads, not general script authorization. */
export type ResourceChangedReadGuard = (request: ResourceChangedReadRequest) => void;

type ChangedReadCheck = (request: ResourceChangedReadRequest) => Promise<void>;

function resolveApplication(ctx: Context): Application | undefined {
  const context = ctx as any;
  return context.tego || context.app?.__application;
}

function requireApplication(ctx: Context): Application {
  const app = resolveApplication(ctx);
  if (!app) {
    throw new Error('Application is not available in event-source context');
  }
  return app;
}

function logApplicationError(ctx: Context, error: unknown) {
  const app = resolveApplication(ctx);
  const logger = app?.logger || (ctx as any).logger;
  logger?.error?.(error);
}

function isSameBasic(val1: any, val2: any): boolean {
  if (val1 instanceof Date || val2 instanceof Date) {
    return new Date(val1).getTime() === new Date(val2).getTime();
  }
  return val1 === val2;
}
function getLostKey(smallOne: any, bigOne: any, path = ''): string[] {
  const lostKeys: Set<string> = new Set();
  if (typeof bigOne !== 'object' || bigOne === null) {
    if (smallOne === undefined) {
      return [path];
    }
    return [];
  }
  const bigKeys = Object.keys(bigOne);
  for (const key of bigKeys) {
    let keyLabel = path ? `${path}.${key}` : key;
    if (Array.isArray(bigOne)) {
      keyLabel = path; // 去掉数组中的点 (e.g., 'items.0' becomes 'items')
    }
    if (smallOne?.[key] === undefined) {
      lostKeys.add(keyLabel);
      continue;
    } else {
      const result = getLostKey(smallOne?.[key], bigOne?.[key], keyLabel);
      for (const item of result) {
        lostKeys.add(item);
      }
    }
  }
  return [...lostKeys];
}

// 只用得出before(数据库值)针对after(前端参数)中不同的key
// after(前端参数)多余的部分不算在内
function getDiffKeyExceptAfter(before: any, after: any, path = ''): string[] {
  if (after === null || after === undefined) {
    return [];
  }
  if (typeof before !== 'object' || typeof after !== 'object' || before === null || after === null) {
    // 一旦其中一个有值
    if (!isSameBasic(before, after)) {
      return [path];
    } else {
      return [];
    }
  }
  if (Array.isArray(before) && Array.isArray(after) && before.length !== after.length) {
    return [path];
  }

  const beforeDiffKeys: Set<string> = new Set();
  const beforeKeys = Object.keys(before);
  for (const key of beforeKeys) {
    if (after?.[key] === undefined) {
      continue;
    }
    let keyLabel = path ? `${path}.${key}` : key;
    if (Array.isArray(after)) {
      keyLabel = path; // 去掉数组中的点 (e.g., 'items.0' becomes 'items')
    }
    if (before?.[key] === undefined) {
      beforeDiffKeys.add(keyLabel);
      continue;
    } else {
      const result = getDiffKeyExceptAfter(before?.[key], after?.[key], keyLabel);
      for (const item of result) {
        beforeDiffKeys.add(item);
      }
    }
  }
  return [...beforeDiffKeys];
}

/** 获得真正变动的数据库字段 */
export function getChanged(
  ctx: Context,
  readCheck?: ChangedReadCheck,
): () => Promise<{ changed?: string[]; data?: any; error: Error }> {
  return async function () {
    try {
      const params = lodash.cloneDeep(ctx.action.params) as ActionParams;
      // const changedKeys = new Set(Object.keys(params.values));
      const fieldsObj: Record<string, IField> = {};
      const app = requireApplication(ctx);
      const c = app.mainDataSource.collectionManager.getCollection(ctx.action.resourceName);
      const collectionRepo = ctx.db.getRepository(c.name);
      const fields = c.getFields();
      for (const field of fields) {
        fieldsObj[field.options.name] = field;
      }

      let appendSet: Set<string> = new Set();
      if (params.updateAssociationValues) {
        appendSet = new Set(params.updateAssociationValues);
      }
      for (const key of appendSet) {
        if (!fieldsObj[key]) {
          continue;
        }
        const type = fieldsObj[key].options.type;
        if (type === 'virtual') {
          appendSet.delete(key);
          continue;
        }
      }
      const read = async () => {
        const query = { filter: { id: params.filterByTk }, appends: [...appendSet] };
        if (readCheck) {
          await readCheck(
            Object.freeze({
              dataSourceName: 'main',
              collectionName: c.name,
              collection: c,
              params: Object.freeze({
                filter: Object.freeze(lodash.cloneDeep(query.filter)),
                appends: Object.freeze([...query.appends]),
              }),
              context: ctx,
            }),
          );
        }
        return collectionRepo.findOne(query);
      };
      let dataBefore = (await read()).toJSON();

      const lostKeys = getLostKey(dataBefore, params.values);
      for (const lostKey of lostKeys) {
        if (
          lostKey.includes('.') ||
          (fieldsObj[lostKey] !== undefined &&
            ['belongsTo', 'belongsToMany', 'hasOne', 'hasMany'].includes(fieldsObj[lostKey].options.type))
        ) {
          appendSet.add(lostKey);
        }
      }

      dataBefore = (await read()).toJSON();

      const changed = getDiffKeyExceptAfter(dataBefore, params.values);
      return {
        error: null,
        data: dataBefore,
        changed,
      };
    } catch (err) {
      logApplicationError(ctx, err);
      return {
        error: err.stack,
      };
    }
  };
}

export class WebhookController {
  constructor(private readonly changedReadGuard?: ResourceChangedReadGuard) {
    if (changedReadGuard !== undefined && typeof changedReadGuard !== 'function') {
      throw new TypeError('Resource changed read guard must be a function');
    }
  }

  async getLink(ctx: Context) {
    const {
      params: { name },
    } = ctx.action;
    const where = {};
    if (name) {
      where['filter'] = {
        name: name,
        type: 'code',
        enabled: true,
      };
    }

    if (!name) {
      throw new Error('not support');
    }

    const { currentUser, currentRole } = ctx.state;
    const { model: UserModel } = ctx.db.getCollection('users');
    const userInfo = {
      user: UserModel.build(currentUser).desensitize(),
      roleName: currentRole,
    };

    const app = requireApplication(ctx);
    const pluginWorkflow = app.getPlugin(PluginWorkflow) as PluginWorkflow;
    const repo = ctx.db.getRepository(EVENT_SOURCE_COLLECTION);
    const webhook = await repo.findOne(where);
    const webhookCtx = {
      request: ctx.request,
      action: ctx.action,
      body: '',
    };
    await evalSimulate(webhook.code, {
      ctx: webhookCtx,
      lib: {
        JSON,
        Math,
        dayjs,
      },
    });
    if (webhook?.workflowKey) {
      const wfRepo = ctx.db.getRepository('workflows');
      const wf = await wfRepo.findOne({ filter: { key: webhook.workflowKey, enabled: true } });
      const processor = await pluginWorkflow.triggerFromEventSource(
        wf,
        { data: webhookCtx.body, ...userInfo },
        { httpContext: ctx },
      );
      if (!processor) {
        return ctx.throw(500, 'Workflow should be sync.');
      }
      const { lastSavedJob } = processor;
      if (typeof ctx.body === 'undefined') {
        ctx.withoutDataWrapping = true;
        ctx.body = lastSavedJob.result;
      }
      return;
    }
    if (webhookCtx.body) {
      ctx.withoutDataWrapping = true;
      ctx.body = webhookCtx.body;
      return;
    }
  }
  async test(ctx: Context) {
    const { name, params, body } = ctx.action.params.values;
    ctx.request.query = params;
    ctx.action.params = params || {};
    ctx.action.params.name = name;
    ctx.action.params.values = body;
    await new WebhookController().getLink(ctx);
  }

  async action(ctx: Context, action: { code: string }) {
    let readRefused = false;
    let readError: unknown;
    const readCheck: ChangedReadCheck | undefined =
      this.changedReadGuard &&
      (async (request) => {
        try {
          const result: unknown = this.changedReadGuard(request);
          if (result !== undefined) {
            await result;
            throw new TypeError('Resource changed read guard must return undefined synchronously');
          }
        } catch (error) {
          readRefused = true;
          readError = error;
          throw error;
        }
      });
    // 兼容旧逻辑：
    // - body: 保持为空字符串，确保现有脚本行为不变
    // - originalBody: 保存 action 执行后的响应数据，供脚本访问（资源操作后事件可用）
    //   脚本可以通过 ctx.originalBody 获取 action 的响应，然后决定是否赋值给 ctx.body 传递给工作流
    const webhookCtx = {
      request: ctx.request,
      action: ctx.action,
      body: '',
      originalBody: ctx.body, // action 执行后的响应数据，可用于资源操作后事件获取 action 结果
      getChanged: getChanged(ctx, readCheck),
    };
    let body: unknown;
    try {
      // TODO: 这里不应该简单 try catch，如果用户想要 throw 的时候应该让它能 throw 出去，给到客户端
      await evalSimulate(action.code, {
        ctx: webhookCtx,
        lib: {
          JSON,
          Math,
          dayjs,
        },
      });
      body = webhookCtx.body;
    } catch (err) {
      logApplicationError(ctx, err);
      body = null;
    }
    // A script may catch helper errors, but it cannot authorize a refused raw read.
    // 脚本可以捕获普通辅助函数错误，但不能吞掉原始读取的授权拒绝。
    if (readRefused) throw readError;
    return body;
  }

  async triggerWorkflow(ctx, action, body, repositoryContext?: Pick<Context, 'state'>): Promise<Processor | void> {
    // 只有绑定工作流才执行；部分资源动作上下文没有请求级 db。
    if (!action.workflowKey) {
      return;
    }
    const app = requireApplication(ctx);
    const db = ctx.db ?? app.db;
    if (!db) {
      throw new Error('Database is not available in event-source context');
    }
    const { currentUser, currentRole } = ctx?.state || {};
    const userCollection = db.getCollection('users');
    const { model: UserModel } = userCollection;
    const userInfo = {
      user: currentUser ? UserModel.build(currentUser).desensitize() : null,
      roleName: currentRole,
    };
    const pluginWorkflow = app.getPlugin(PluginWorkflow) as PluginWorkflow;
    const wfRepo = db.getRepository('workflows');
    const wf = await wfRepo.findOne({ filter: { key: action.workflowKey, enabled: true } });
    // 与历史行为一致：未配置时默认透传 httpContext；仅显式 useHttpContext=false 时关闭
    const useHttpContext = action?.options?.useHttpContext !== false;
    // Queued delivery retains canonical state through the workflow's non-HTTP context.
    // 队列交付通过工作流原有非HTTP上下文保留可信身份，不重建HTTP请求。
    const triggerOptions = useHttpContext
      ? { httpContext: ctx }
      : repositoryContext
        ? { context: repositoryContext }
        : {};
    return await pluginWorkflow.triggerFromEventSource(wf, { data: body, ...userInfo }, triggerOptions);
  }
}
