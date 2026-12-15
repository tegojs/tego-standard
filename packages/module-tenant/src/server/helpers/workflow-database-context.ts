import { TENANT_ENABLED_MODES } from '../constants';
import { translateTenantError } from '../locale';
import { applyTenantFilterToContext } from './tenant-filter';

const installed = Symbol('workflow-database-context');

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
          ...repositoryContext,
          state: {
            ...repositoryContext.state,
            ...tenant,
            ...auth,
            currentTenant: { ...tenant.currentTenant, id: tenant.currentTenantId },
            ...(auth.currentUserId != null ? { currentUser: { id: auth.currentUserId } } : {}),
          },
        };
        let active = true;
        const deny = () => {
          throw new Error(translateTenantError(context, 'recordUnavailable'));
        };
        const assertCurrent = () => {
          if (
            !active ||
            identity !== JSON.stringify([execution.get('tenantContext') || {}, execution.get('authContext') || {}])
          )
            deny();
        };
        const bindOptions = (db, options: any = {}) => {
          const transaction =
            processor.transaction?.sequelize === db.sequelize ? processor.transaction : options.transaction;
          if (
            processor.transaction?.sequelize === db.sequelize &&
            options.transaction &&
            options.transaction !== processor.transaction
          )
            deny();
          if (transaction && (transaction.sequelize !== db.sequelize || transaction.finished)) deny();
          return {
            ...options,
            context: {
              ...context,
              state: {
                ...context.state,
                ...tenant,
                ...auth,
                currentTenant: { ...tenant.currentTenant, id: tenant.currentTenantId },
              },
            },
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
              const value = Reflect.get(target, method, target);
              if (['create', 'createMany', 'updateOrCreate', 'firstOrCreate'].includes(String(method))) {
                return async (options = {}) => {
                  await assertActor(db, collection);
                  return method === 'create'
                    ? receiver.create(options)
                    : value.call(receiver, bindOptions(db, options));
                };
              }
              return typeof value === 'function' ? value.bind(target) : value;
            },
          });
        };
        const bindDatabase = (db: any) =>
          new Proxy(db, {
            get(target, key) {
              if (key === 'getRepository') return (...args) => bindRepository(target, target.getRepository(...args));
              if (key !== 'getModel') {
                const value = Reflect.get(target, key, target);
                return typeof value === 'function' ? value.bind(target) : value;
              }
              return (collectionName: string) => {
                const model = target.getModel(collectionName);
                const collection = target.getCollection(collectionName);
                if (!TENANT_ENABLED_MODES.includes(collection?.options?.tenancy) || collection.isView?.()) return model;
                return new Proxy(model, {
                  get(original, method) {
                    if (method !== 'bulkCreate') return Reflect.get(original, method, original);
                    return async (values, options: any = {}) => {
                      assertCurrent();
                      const tenantId = tenant.currentTenantId;
                      if (tenantId == null || tenantId === '')
                        throw new Error(translateTenantError(context, 'tenantContextRequired'));
                      // Conflict updates are writes to existing rows, outside this insertion contract.
                      if (options.updateOnDuplicate || options.include) deny();
                      const withContext = (opts) => {
                        Object.assign(opts, bindOptions(target, opts));
                        if (opts.fields) opts.fields = [...new Set([...opts.fields, 'tenantId'])];
                        if (opts.updateOnDuplicate || opts.include) deny();
                      };
                      // A per-call subclass preserves native hooks without changing the shared model.
                      class ContextModel extends model {
                        static async runHooks(hook, ...args) {
                          const result = await model.runHooks.call(this, hook, ...args);
                          if (hook === 'beforeBulkCreate' || hook === 'beforeCreate') {
                            await assertActor(target, collection);
                            if (collection.model !== model || collection.isView?.()) deny();
                            const rows = Array.isArray(args[0]) ? args[0] : [args[0]];
                            for (const row of rows) row.set('tenantId', tenantId);
                            withContext(args[1]);
                          }
                          return result;
                        }
                      }
                      Object.defineProperty(ContextModel, 'name', { value: model.name });
                      await assertActor(target, collection);
                      const boundOptions = { ...options };
                      withContext(boundOptions);
                      return model.bulkCreate.call(
                        ContextModel,
                        values.map((value) => ({ ...value, tenantId })),
                        boundOptions,
                      );
                    };
                  },
                });
              };
            },
          });
        const originalOptions = processor.options;
        const db = bindDatabase(originalOptions.httpContext?.db || originalOptions.context?.db || app.db);
        const boundProcessor = Object.create(processor);
        boundProcessor.options = {
          ...originalOptions,
          db,
          context: { ...context, db },
          httpContext: Object.assign(Object.create(originalOptions.httpContext || null), context, { db }),
        };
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
