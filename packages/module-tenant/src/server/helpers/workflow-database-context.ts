import { MagicAttributeModel, Op } from '@tego/server';

import { TENANT_ENABLED_MODES } from '../constants';
import { translateTenantError } from '../locale';
import { applyTenantFilterToContext } from './tenant-filter';
import { createWorkflowContextOptions } from './workflow-context-view';
import { createWorkflowScriptQueries } from './workflow-script-queries';

const installed = Symbol('workflow-database-context');
// Symbol.for keeps the optional script bridge independent of package installation paths.
// 使用全局符号避免可选脚本桥接依赖工作区或发布安装路径。
const WORKFLOW_SCRIPT_MODULE_RESOLVER = Symbol.for('@tachybase/module-workflow.script-module-resolver');

/** Bind code-node repository writes and native bulk inserts to saved identity; not an ACL executor. */
export function registerWorkflowDatabaseContext(app: any) {
  const install = (plugin: any) => {
    if (plugin.name !== 'workflow' || !plugin.registerInstruction || plugin[installed]) return;
    plugin[installed] = true;
    const wrap = (name: string) => {
      if (!['data-mapping', 'script'].includes(name)) return;
      const instruction = plugin.instructions.get(name);
      if (!instruction || instruction[installed]) return;
      instruction[installed] = true;
      const run = instruction.run;
      instruction.run = async function (node, input, processor) {
        const execution = processor.execution;
        const tenant = structuredClone(execution.get('tenantContext') || {});
        const auth = structuredClone(execution.get('authContext') || {});
        const identity = JSON.stringify([tenant, auth]);
        const repositoryContext = processor.getRepositoryContext();
        const context = {
          state: {
            ...repositoryContext.state,
            ...tenant,
            ...auth,
            currentTenant: { ...tenant.currentTenant, id: tenant.currentTenantId },
            ...(auth.currentUserId != null ? { currentUser: { id: auth.currentUserId } } : {}),
          },
        };
        const transactionTargets = new WeakMap<object, any>();
        const databaseFacades = new WeakMap<object, any>();
        const sequelizeFacades = new WeakMap<object, any>();
        let safeContext: any;
        let scriptQueries: ReturnType<typeof createWorkflowScriptQueries>;
        let active = true;
        const deny = () => {
          throw new Error(translateTenantError(context, 'recordUnavailable'));
        };
        // Never hand workflow code a Sequelize instance or callable value / 绝不向工作流脚本暴露 ORM 实例或可调用值
        const cloneScriptResult = (value: any, seen = new WeakMap<object, any>()): any => {
          if (typeof value === 'function') return undefined;
          if (!value || typeof value !== 'object') return value;
          const existing = seen.get(value);
          if (existing) return existing;
          if (value instanceof Date) return new Date(value.getTime());
          if (Buffer.isBuffer(value)) return Buffer.from(value);
          if (Array.isArray(value)) {
            const result: any[] = [];
            seen.set(value, result);
            for (const item of value) result.push(cloneScriptResult(item, seen));
            return result;
          }

          if (typeof value.get === 'function' && typeof value.toJSON === 'function' && value.dataValues) {
            const result = Object.create(null);
            seen.set(value, result);
            // Retain association models until this recursive clone; magic attributes also honor serializer visibility.
            // 关联模型留给当前递归安全克隆处理，魔术属性同时遵守序列化的隐藏字段规则。
            const values = value.get();
            const serialized = value instanceof MagicAttributeModel ? value.toJSON() : values;
            const dataValues = Object.create(null);
            const model = value.constructor;
            seen.set(serialized, dataValues);
            for (const key of Reflect.ownKeys(serialized)) {
              const descriptor = Object.getOwnPropertyDescriptor(serialized, key);
              if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) continue;
              dataValues[key] = cloneScriptResult(model?.associations?.[key] ? values[key] : descriptor.value, seen);
            }
            if (value instanceof MagicAttributeModel) {
              const key = value.magicAttribute;
              const options = value.getDataValue(key);
              if (options && typeof options === 'object' && !model.collection.getField(key)?.options.hidden) {
                const safeOptions = Object.create(null);
                for (const name of Object.keys(options)) {
                  if (Object.hasOwn(serialized, name)) safeOptions[name] = dataValues[name];
                }
                dataValues[key] = safeOptions;
              }
            }
            if (dataValues && typeof dataValues === 'object') Object.assign(result, dataValues);
            const snapshotRow = () => cloneScriptProperties(result);
            Object.defineProperties(result, {
              dataValues: { enumerable: false, get: snapshotRow },
              get: {
                enumerable: false,
                value: (key?: unknown) => (typeof key === 'string' ? result[key] : snapshotRow()),
              },
              getDataValue: {
                enumerable: false,
                value: (key: string) => (typeof key === 'string' ? result[key] : undefined),
              },
              toJSON: { enumerable: false, value: snapshotRow },
            });
            // Local display edits affect this detached row only; the methods above remain read-only.
            // 显示字段的本地修改仅作用于当前行副本，上述方法仍不可覆盖。
            return result;
          }

          return cloneScriptProperties(value, seen);
        };
        const cloneScriptProperties = (value: any, seen = new WeakMap<object, any>()): any => {
          const result = Object.create(null);
          seen.set(value, result);
          for (const key of Reflect.ownKeys(value)) {
            const descriptor = Object.getOwnPropertyDescriptor(value, key);
            if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) continue;
            Object.defineProperty(result, key, {
              configurable: true,
              enumerable: true,
              writable: true,
              value: cloneScriptResult(descriptor.value, seen),
            });
          }
          return result;
        };
        const assertCurrent = () => {
          if (
            !active ||
            identity !== JSON.stringify([execution.get('tenantContext') || {}, execution.get('authContext') || {}])
          )
            deny();
        };
        const unwrapTransaction = (transaction: any) =>
          transaction && typeof transaction === 'object'
            ? transactionTargets.get(transaction) || transaction
            : transaction;
        const bindOptions = (db, options: any = {}) => {
          const requested = unwrapTransaction(options.transaction);
          const inherited = processor.transaction?.sequelize === db.sequelize ? processor.transaction : undefined;
          if (inherited && requested && requested !== inherited) deny();
          const transaction = inherited || requested;
          if (transaction && (transaction.sequelize !== db.sequelize || transaction.finished)) deny();
          return {
            ...options,
            context: safeContext,
            transaction,
          };
        };
        const assertActor = async (db, collection) => {
          assertCurrent();
          if (db.getCollection(collection.name) !== collection) deny();
          if (!TENANT_ENABLED_MODES.includes(collection.options.tenancy)) return;
          const tenantId = tenant.currentTenantId;
          if (tenantId == null || tenantId === '')
            throw new Error(translateTenantError(context, 'tenantContextRequired'));
          const currentTenant = await app.db.getRepository('tenants').findOne({
            filter: { id: tenantId, enabled: true },
            useMaster: true,
            transaction: null,
          });
          if (!currentTenant) deny();
          if (auth.currentRole || auth.currentUserId != null) {
            if (auth.currentUserId == null) deny();
            const user = await app.db.getRepository('users').findOne({
              filterByTk: auth.currentUserId,
              appends: ['roles'],
              useMaster: true,
              transaction: null,
            });
            if (!user || !(await app.authManager.userStatusService?.checkUserStatus(user.id))?.allowed) deny();
            if (
              auth.currentRole === 'root'
                ? user.get('specialRole') !== 'root'
                : !(user.get('roles') || []).some(
                    (role) => (typeof role === 'string' ? role : role.get('name')) === auth.currentRole,
                  )
            )
              deny();
          }
          assertCurrent();
        };
        const bindRepository = (db, repository) => {
          const collection = repository.collection;
          // Native updateOrCreate drops context while forwarding to findOne/create/update.
          // Keep those internal calls on a context-bound receiver as well.
          const receiver = Object.create(repository);
          for (const [method, action] of Object.entries({
            create: 'create',
            find: 'list',
            findOne: 'get',
            update: 'update',
            count: 'count',
          })) {
            receiver[method] = async (options = {}) => {
              await assertActor(db, collection);
              const bound = bindOptions(db, options);
              const scoped = applyTenantFilterToContext(bound.context, collection, action, bound);
              return repository[method].call(receiver, scoped);
            };
          }
          return new Proxy(repository, {
            get(target, method) {
              const key = String(method);
              if (key === 'collection') return bindCollection(db, collection);
              if (key === 'model') return bindModel(db, collection);
              if (['find', 'findOne', 'update', 'count'].includes(key)) {
                return async (options = {}) => cloneScriptResult(await receiver[key](options));
              }
              if (key === 'findById') {
                return async (id: string | number, options: any = {}) => {
                  if (id == null) {
                    await assertActor(db, collection);
                    return null;
                  }
                  const primaryKey = collection.model.primaryKeyAttribute;
                  if (!primaryKey || !['string', 'number'].includes(typeof id)) deny();
                  const filter = { [primaryKey]: id };
                  return cloneScriptResult(
                    await receiver.findOne({
                      ...options,
                      targetCollection: collection.name,
                      filterByTk: undefined,
                      filter: options.filter ? { $and: [options.filter, filter] } : filter,
                    }),
                  );
                };
              }
              const value = Reflect.get(target, method, target);
              if (['create', 'createMany', 'updateOrCreate', 'firstOrCreate'].includes(key)) {
                return async (options = {}) => {
                  await assertActor(db, collection);
                  const result =
                    method === 'create'
                      ? await receiver.create(options)
                      : await value.call(receiver, bindOptions(db, options));
                  return cloneScriptResult(result);
                };
              }
              if (key === 'name' || key === 'collectionName') return value;
              if (typeof value === 'function') return () => deny();
              return value == null || ['string', 'number', 'boolean'].includes(typeof value) ? value : undefined;
            },
          });
        };
        const bindModel = (db: any, collection: any) => {
          const model = collection.model;
          const tenantAware = TENANT_ENABLED_MODES.includes(collection.options?.tenancy);
          const runModelRead = async (method: 'findAll' | 'findOne' | 'findByPk' | 'count', args: any[]) => {
            assertCurrent();
            if (db.getCollection(collection.name) !== collection || collection.model !== model) deny();
            const optionsIndex = method === 'findByPk' ? 1 : 0;
            const options = method === 'findByPk' ? args[1] || {} : args[0] || {};
            const boundOptions = bindOptions(db, options);
            const includes = await scriptQueries.prepareIncludes(collection, boundOptions.include);
            if (includes) boundOptions.include = includes.include;
            if (tenantAware) {
              const tenantId = tenant.currentTenantId;
              if (tenantId == null || tenantId === '')
                throw new Error(translateTenantError(context, 'tenantContextRequired'));
              const tenantIds =
                collection.options.tenancy === 'tenantInherited'
                  ? [...new Set([tenantId, ...(tenant.currentTenantDescendantIds || [])])]
                  : [tenantId];
              const includeLegacy =
                !context.state.workflowExcludeLegacyData &&
                (collection.options.legacyDataTenantIds || []).some((item) => `${item}` === `${tenantId}`);
              const tenantWhere = includeLegacy
                ? {
                    [Op.or]: [
                      { tenantId: tenantIds.length === 1 ? tenantIds[0] : { [Op.in]: tenantIds } },
                      { tenantId: null },
                    ],
                  }
                : { tenantId: tenantIds.length === 1 ? tenantIds[0] : { [Op.in]: tenantIds } };
              const predicates = [boundOptions.where, tenantWhere].filter(Boolean);
              boundOptions.where = predicates.length === 1 ? predicates[0] : { [Op.and]: predicates };
            }
            await assertActor(db, collection);
            includes?.assertCurrent();
            const callArgs = [...args];
            if (method === 'findByPk') {
              const [primaryKey] = callArgs;
              const key = typeof primaryKey === 'object' ? primaryKey : { [model.primaryKeyAttribute]: primaryKey };
              const predicates = [boundOptions.where, key].filter(Boolean);
              boundOptions.where = predicates.length === 1 ? predicates[0] : { [Op.and]: predicates };
              callArgs.splice(0, 1, boundOptions);
            } else {
              callArgs[optionsIndex] = boundOptions;
            }
            return cloneScriptResult(await model[method].apply(model, callArgs));
          };
          return new Proxy(Object.create(null), {
            get(_target, method) {
              const key = String(method);
              if (key === 'sequelize') return sequelizeFacades.get(db);
              if (key === 'name' || key === 'primaryKeyAttribute') return model[key];
              if (key === 'primaryKeyAttributes') return [...model.primaryKeyAttributes];
              if (['findAll', 'findOne', 'findByPk', 'count'].includes(key))
                return (...args: any[]) => runModelRead(key as any, args);
              if (key !== 'bulkCreate') return () => deny();
              return async (values, options: any = {}) => {
                assertCurrent();
                if (
                  db.getCollection(collection.name) !== collection ||
                  collection.model !== model ||
                  collection.isView?.()
                )
                  deny();
                const boundOptions = { ...options };
                const withContext = (opts) => {
                  Object.assign(opts, bindOptions(db, opts));
                  if (tenantAware) {
                    if (opts.fields) opts.fields = [...new Set([...opts.fields, 'tenantId'])];
                    if (opts.updateOnDuplicate || opts.include) deny();
                  }
                };
                if (!tenantAware) {
                  withContext(boundOptions);
                  return cloneScriptResult(await model.bulkCreate.call(model, values, boundOptions));
                }

                const tenantId = tenant.currentTenantId;
                if (tenantId == null || tenantId === '')
                  throw new Error(translateTenantError(context, 'tenantContextRequired'));
                // Conflict updates are writes to existing rows, outside this insertion contract.
                if (options.updateOnDuplicate || options.include) deny();
                // A per-call subclass preserves native hooks without changing the shared model.
                class ContextModel extends model {
                  static async runHooks(hook, ...args) {
                    const result = await model.runHooks.call(this, hook, ...args);
                    if (hook === 'beforeBulkCreate' || hook === 'beforeCreate') {
                      await assertActor(db, collection);
                      if (collection.model !== model || collection.isView?.()) deny();
                      const rows = Array.isArray(args[0]) ? args[0] : [args[0]];
                      for (const row of rows) row.set('tenantId', tenantId);
                      withContext(args[1]);
                    }
                    return result;
                  }
                }
                Object.defineProperty(ContextModel, 'name', { value: model.name });
                await assertActor(db, collection);
                withContext(boundOptions);
                return cloneScriptResult(
                  await model.bulkCreate.call(
                    ContextModel,
                    values.map((value) => ({ ...value, tenantId })),
                    boundOptions,
                  ),
                );
              };
            },
          });
        };
        const bindCollection = (db: any, collection: any) => {
          if (!collection) return undefined;
          const options = {
            tenancy: collection.options?.tenancy,
            legacyDataTenantIds: [...(collection.options?.legacyDataTenantIds || [])],
          };
          return scriptQueries.registerCollection(
            Object.freeze({
              name: collection.name,
              options: Object.freeze(options),
              fields: scriptQueries.fields(collection),
              model: bindModel(db, collection),
              repository: bindRepository(db, collection.repository),
              db: databaseFacades.get(db),
              isView: () => Boolean(collection.isView?.()),
            }),
            collection,
          );
        };
        const bindDatabase = (db: any) => {
          const database = Object.create(null);
          databaseFacades.set(db, database);
          const transactionView = (transaction: any) => {
            const view = Object.create(null);
            transactionTargets.set(view, transaction);
            Object.defineProperties(view, {
              finished: { enumerable: true, get: () => transaction.finished },
              LOCK: { enumerable: true, value: transaction.LOCK },
              commit: { enumerable: true, value: () => transaction.commit() },
              rollback: { enumerable: true, value: () => transaction.rollback() },
            });
            return Object.freeze(view);
          };
          const safeSequelize = Object.freeze({
            // These pure builders are already available through script module imports.
            // 这些纯表达式构造器已可通过脚本模块导入使用，不暴露数据库实例。
            ...Object.fromEntries(
              ['col', 'fn', 'cast', 'literal'].map((method) => [
                method,
                (...args: any[]) => {
                  assertCurrent();
                  return db.sequelize[method](...args);
                },
              ]),
            ),
            getDialect: () => db.sequelize.getDialect(),
            query: () => deny(),
            transaction: (optionsOrCallback?: any, callback?: (transaction: any) => unknown) => {
              let options = optionsOrCallback;
              if (typeof optionsOrCallback === 'function') {
                callback = optionsOrCallback;
                options = undefined;
              }
              const bound = options ? { ...options } : {};
              if (bound.transaction) bound.transaction = unwrapTransaction(bound.transaction);
              if (callback)
                return db.sequelize.transaction(bound, (transaction: any) => callback(transactionView(transaction)));
              return db.sequelize.transaction(bound).then(transactionView);
            },
          });
          sequelizeFacades.set(db, safeSequelize);
          Object.defineProperties(database, {
            getRepository: {
              value: (...args: any[]) => bindRepository(db, db.getRepository(...args)),
            },
            getModel: {
              value: (name: string) => {
                const collection = db.getCollection(name);
                return collection ? bindModel(db, collection) : undefined;
              },
            },
            getCollection: {
              value: (name: string) => bindCollection(db, db.getCollection(name)),
            },
            sequelize: { value: safeSequelize, enumerable: true },
          });
          return Object.freeze(database);
        };
        const originalOptions = processor.options;
        const rawDb = originalOptions.httpContext?.db || originalOptions.context?.db || app.db;
        const db = bindDatabase(rawDb);
        const boundOptions = createWorkflowContextOptions(originalOptions, {
          app,
          db,
          rawDb,
          state: context.state,
          identity: { ...tenant, ...auth },
          currentUserId: auth.currentUserId,
          assertCurrent,
          cloneResult: cloneScriptResult,
        });
        safeContext = boundOptions.httpContext;
        scriptQueries = createWorkflowScriptQueries(rawDb, safeContext, assertCurrent, assertActor);
        const boundProcessor = Object.create(processor);
        boundProcessor.options = boundOptions;
        Object.defineProperty(boundProcessor.options, WORKFLOW_SCRIPT_MODULE_RESOLVER, {
          value: scriptQueries.resolveModule,
        });
        try {
          return await run.call(this, node, input, boundProcessor);
        } finally {
          active = false;
        }
      };
    };
    const register = plugin.registerInstruction;
    plugin.registerInstruction = function (name, ...args) {
      const result = register.call(this, name, ...args);
      wrap(name);
      return result;
    };
    for (const name of ['data-mapping', 'script']) wrap(name);
  };
  for (const plugin of app.pm.getPlugins().values()) install(plugin);
  app.on('afterLoadPlugin', install);
}
