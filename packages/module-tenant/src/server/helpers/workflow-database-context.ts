import { Op, type ACL } from '@tego/server';

import { TENANT_ENABLED_MODES } from '../constants';
import { translateTenantError } from '../locale';
import { applyTenantFilterToContext } from './tenant-filter';
import { createWorkflowScriptQueries } from './workflow-script-queries';

const installed = Symbol('workflow-database-context');
// Symbol.for keeps the optional script bridge independent of package installation paths.
// 使用全局符号避免可选脚本桥接依赖工作区或发布安装路径。
const WORKFLOW_SCRIPT_MODULE_RESOLVER = Symbol.for('@tachybase/module-workflow.script-module-resolver');

function freezeDeep<T>(value: T, seen = new WeakSet<object>()): T {
  if (!value || typeof value !== 'object' || seen.has(value)) return value;
  seen.add(value);
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor && Object.hasOwn(descriptor, 'value')) freezeDeep(descriptor.value, seen);
  }
  return Object.freeze(value);
}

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
            const dataValues = cloneScriptResult(value.get({ plain: true }), seen);
            if (dataValues && typeof dataValues === 'object') Object.assign(result, dataValues);
            Object.defineProperties(result, {
              dataValues: { enumerable: false, get: () => cloneScriptResult(dataValues) },
              get: {
                enumerable: false,
                value: (key?: unknown) => (typeof key === 'string' ? result[key] : cloneScriptResult(dataValues)),
              },
              getDataValue: {
                enumerable: false,
                value: (key: string) => (typeof key === 'string' ? result[key] : undefined),
              },
              toJSON: { enumerable: false, value: () => cloneScriptResult(dataValues) },
            });
            return Object.freeze(result);
          }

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
        const requestContext = originalOptions.httpContext || originalOptions.context || Object.create(null);
        const acl: ACL = requestContext.tego?.acl ?? app.acl;
        // Preserve native ACL decisions and filters without exposing the mutable permission registry.
        // 保留原生 ACL 决策与过滤条件，不向脚本暴露可修改的权限注册表。
        const bindAcl = (sourceAcl: ACL) =>
          Object.freeze({
            can: (options: Parameters<ACL['can']>[0]) => {
              assertCurrent();
              return cloneScriptResult(sourceAcl.can(options));
            },
          });
        const scriptAcl = bindAcl(acl);
        const dataSources = requestContext.tego?.dataSourceManager?.dataSources ?? app.dataSourceManager?.dataSources;
        const collectionManager = Object.freeze({
          db,
          getCollection: db.getCollection,
          getRepository: db.getRepository,
        });
        const scriptDataSources = Object.freeze({
          has: (key: string) => {
            assertCurrent();
            return dataSources?.has(key) ?? false;
          },
          get: (key: string) => {
            assertCurrent();
            const source = dataSources?.get(key);
            if (!source) return undefined;
            const manager = source.collectionManager;
            const current =
              (manager === rawDb || manager?.db === rawDb) &&
              (!requestContext.dataSource || requestContext.dataSource === source);
            // Registry discovery is not authorization to query another data source.
            // 查询注册表不代表获得其他数据源的数据库访问权限。
            return Object.freeze({
              name: source.name,
              ...(current ? { collectionManager, acl: source.acl === acl ? scriptAcl : bindAcl(source.acl) } : {}),
            });
          },
        });
        safeContext = Object.create(requestContext);
        Object.defineProperties(safeContext, {
          db: { enumerable: true, configurable: false, value: db },
          // Request extensions can attach ORM rows with non-cloneable association metadata.
          // 请求扩展可能附带包含不可克隆关联元数据的 ORM 记录；脚本只接收其数据副本。
          state: { enumerable: true, configurable: false, value: freezeDeep(cloneScriptResult(context.state)) },
          tego: {
            enumerable: true,
            configurable: false,
            value: Object.freeze({
              db,
              acl: scriptAcl,
              dataSourceManager: Object.freeze({ dataSources: scriptDataSources }),
            }),
          },
          plugin: { enumerable: false, configurable: false, value: undefined },
          app: { enumerable: false, configurable: false, value: undefined },
        });
        scriptQueries = createWorkflowScriptQueries(rawDb, safeContext, assertCurrent, assertActor);
        const boundProcessor = Object.create(processor);
        boundProcessor.options = {
          ...originalOptions,
          db,
          context: safeContext,
          httpContext: safeContext,
        };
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
