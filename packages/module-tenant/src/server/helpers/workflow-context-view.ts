import type { ACL } from '@tego/server';

function freezeDeep<T>(value: T, seen = new WeakSet<object>()): T {
  if (!value || typeof value !== 'object' || seen.has(value)) return value;
  seen.add(value);
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor && Object.hasOwn(descriptor, 'value')) freezeDeep(descriptor.value, seen);
  }
  return Object.freeze(value);
}

/** Forward native context behavior while replacing only protected capabilities. / 仅替换受保护能力，转发原生上下文行为。 */
function createContextView(
  source: any,
  protectedProperties: Record<PropertyKey, any>,
  mapValue: (value: any) => any,
  writeThrough = true,
) {
  const local = Object.create(null);
  const methods = new Map<PropertyKey, { original: Function; wrapped: Function }>();
  const view = new Proxy(Object.create(null), {
    get(_target, key) {
      if (Object.hasOwn(protectedProperties, key)) return Reflect.get(protectedProperties, key, view);
      if (Object.hasOwn(local, key)) return Reflect.get(local, key, view);
      const value = Reflect.get(source, key, view);
      if (typeof value !== 'function') return mapValue(value);
      const cached = methods.get(key);
      if (cached?.original === value) return cached.wrapped;
      const wrapped = (...args: any[]) => {
        const result = Reflect.apply(value, view, args);
        return result instanceof Promise ? result.then(mapValue) : mapValue(result);
      };
      methods.set(key, { original: value, wrapped });
      return wrapped;
    },
    set(_target, key, value) {
      if (Object.hasOwn(protectedProperties, key)) return false;
      return Reflect.set(writeThrough ? source : local, key, value);
    },
    has(_target, key) {
      return Object.hasOwn(protectedProperties, key) || key in local || key in source;
    },
    ownKeys() {
      return [
        ...new Set([...Reflect.ownKeys(source), ...Reflect.ownKeys(local), ...Reflect.ownKeys(protectedProperties)]),
      ];
    },
    getOwnPropertyDescriptor(_target, key) {
      const descriptor =
        Object.getOwnPropertyDescriptor(protectedProperties, key) ||
        Object.getOwnPropertyDescriptor(local, key) ||
        Object.getOwnPropertyDescriptor(source, key);
      return (
        descriptor && {
          configurable: true,
          enumerable: descriptor.enumerable,
          get: () => view[key],
          set: (value) => {
            Reflect.set(view, key, value);
          },
        }
      );
    },
    defineProperty(_target, key, descriptor) {
      if (Object.hasOwn(protectedProperties, key)) return false;
      return Reflect.defineProperty(writeThrough ? source : local, key, descriptor);
    },
    deleteProperty(_target, key) {
      if (Object.hasOwn(protectedProperties, key)) return false;
      return Reflect.deleteProperty(writeThrough ? source : local, key);
    },
    setPrototypeOf: () => false,
    preventExtensions: () => false,
  });
  return view;
}

interface WorkflowContextScope {
  app: any;
  db: any;
  rawDb: any;
  state: Record<string, any>;
  identity: Record<string, any>;
  currentUserId?: string | number;
  assertCurrent: () => void;
  cloneResult: (value: any) => any;
}

/** Preserve native execution options with scoped databases and saved identity. / 保留原生执行参数，并绑定数据库和保存的身份。 */
export function createWorkflowContextOptions(originalOptions: any, scope: WorkflowContextScope) {
  const { app, db, rawDb, state, identity, currentUserId, assertCurrent, cloneResult } = scope;
  let safeContext: any;
  const requestContext = originalOptions.httpContext || originalOptions.context || Object.create(null);
  const acl: ACL = requestContext.tego?.acl ?? app.acl;
  // Preserve native ACL decisions and filters without exposing the mutable permission registry.
  // 保留原生 ACL 决策与过滤条件，不向脚本暴露可修改的权限注册表。
  const bindAcl = (sourceAcl: ACL) =>
    Object.freeze({
      can: (options: Parameters<ACL['can']>[0]) => {
        assertCurrent();
        return cloneResult(sourceAcl.can(options));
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
      return source ? bindDataSource(source) : undefined;
    },
  });
  const views = new WeakMap<object, any>([[rawDb, db]]);
  const mapValue = (value: any): any => {
    if (!value || !['object', 'function'].includes(typeof value)) return value;
    if (views.has(value)) return views.get(value);
    // ORM state remains readable without publishing its database and association metadata.
    // ORM 状态保留数据读取能力，不公开数据库和关联元数据。
    if (value.dataValues && typeof value.get === 'function' && typeof value.toJSON === 'function')
      return cloneResult(value);
    if (Array.isArray(value)) return value.some((item) => item?.dataValues) ? value.map(mapValue) : value;
    if (Buffer.isBuffer(value) || value instanceof Date || typeof value === 'function') return value;
    // Wrap services carrying a known application/database reference, without walking arbitrary object graphs.
    // 仅包装直接持有已登记应用或数据库引用的服务，不递归遍历任意对象图。
    if (
      ['app', 'db', 'tego', 'dataSource', 'collectionManager', 'context', 'ctx'].some((key) => {
        const reference = Object.getOwnPropertyDescriptor(value, key)?.value;
        return reference && ['object', 'function'].includes(typeof reference) && views.has(reference);
      })
    ) {
      const service = createContextView(value, {}, mapValue, false);
      views.set(value, service);
      views.set(service, service);
      return service;
    }
    return value;
  };
  const identityKeys = [
    ...Object.keys(identity),
    'currentTenant',
    'currentTenantId',
    'currentTenantDescendantIds',
    'currentTenancyMode',
    'currentLegacyDataTenantIds',
    'workflowExcludeLegacyData',
    'currentUser',
    'currentUserId',
    'currentRole',
  ];
  const bindState = (source: any = {}) => {
    if (views.has(source)) return views.get(source);
    const properties = Object.fromEntries(identityKeys.map((key) => [key, state[key]]));
    const currentUser = source.currentUser;
    if (currentUserId != null && `${currentUser?.id}` === `${currentUserId}`) properties.currentUser = currentUser;
    const bound = createContextView(source, freezeDeep(cloneResult(properties)), mapValue);
    views.set(source, bound);
    return bound;
  };
  const bindDataSource = (source: any) => {
    if (views.has(source)) return views.get(source);
    const manager = source.collectionManager;
    const current =
      (manager === rawDb || manager?.db === rawDb) &&
      (!requestContext.dataSource || requestContext.dataSource === source);
    // Registry discovery is not authorization to query another data source.
    // 查询注册表不代表获得其他数据源的数据库访问权限。
    const scopedAcl = current ? (source.acl === acl ? scriptAcl : bindAcl(source.acl)) : undefined;
    const bound = current
      ? createContextView(
          source,
          { name: source.name, options: undefined, collectionManager, acl: scopedAcl },
          mapValue,
          false,
        )
      : Object.freeze({ name: source.name });
    views.set(source, bound);
    views.set(bound, bound);
    if (source.options) views.set(source.options, undefined);
    if (manager && manager !== rawDb) views.set(manager, current ? collectionManager : undefined);
    if (manager?.db && manager.db !== rawDb) views.set(manager.db, undefined);
    if (source.acl) views.set(source.acl, scopedAcl);
    return bound;
  };
  const applicationSources = [app, requestContext.tego, originalOptions.context?.tego].filter(Boolean);
  const bindPlugin = (source: any) => {
    if (!source || views.has(source)) return source && views.get(source);
    const bound = createContextView(source, { app: bindApplication(source.app || app), db }, mapValue, false);
    views.set(source, bound);
    views.set(bound, bound);
    return bound;
  };
  const bindPluginManager = (source: any) => {
    if (!source || views.has(source)) return source && views.get(source);
    const bound = Object.freeze({
      get: (...args: any[]) => {
        assertCurrent();
        return bindPlugin(source.get(...args));
      },
    });
    views.set(source, bound);
    return bound;
  };
  const bindApplication = (source: any) => {
    if (views.has(source)) return views.get(source);
    const application = createContextView(
      source,
      {
        app: undefined,
        plugin: undefined,
        db,
        acl: scriptAcl,
        pm: bindPluginManager(source.pm || source.pluginManager),
        pluginManager: bindPluginManager(source.pluginManager || source.pm),
        getPlugin: (...args: any[]) => {
          assertCurrent();
          return bindPlugin(source.getPlugin?.(...args) ?? source.pm?.get(...args));
        },
        dataSourceManager: Object.freeze({ dataSources: scriptDataSources }),
        get mainDataSource() {
          return scriptDataSources.get('main');
        },
        get context() {
          return safeContext;
        },
        _koa: undefined,
      },
      mapValue,
      false,
    );
    views.set(source, application);
    views.set(application, application);
    if (source._koa) views.set(source._koa, undefined);
    if (source.db && source.db !== rawDb) views.set(source.db, undefined);
    if (source.acl) views.set(source.acl, scriptAcl);
    if (source.dataSourceManager)
      views.set(source.dataSourceManager, Object.freeze({ dataSources: scriptDataSources }));
    return application;
  };
  applicationSources.forEach(bindApplication);
  if (dataSources) views.set(dataSources, scriptDataSources);
  if (originalOptions.plugin) bindPlugin(originalOptions.plugin);
  const bindContext = (source: any) => {
    if (views.has(source)) return views.get(source);
    const bound = createContextView(
      source,
      {
        app: undefined,
        plugin: undefined,
        db,
        state: bindState(source.state || {}),
        tego: bindApplication(source.tego || app),
        get dataSource() {
          return source.dataSource ? scriptDataSources.get(source.dataSource.name) : undefined;
        },
      },
      mapValue,
    );
    views.set(source, bound);
    views.set(bound, bound);
    // Native request/response setters and query caches belong to the live request.
    // 原生请求与响应的 setter 和查询缓存必须写回当前请求。
    for (const key of ['request', 'response']) {
      const native = source[key];
      if (!native || typeof native !== 'object' || views.has(native)) continue;
      const view = createContextView(native, {}, mapValue);
      views.set(native, view);
      views.set(view, view);
    }
    return bound;
  };
  safeContext = bindContext(requestContext);
  return {
    ...originalOptions,
    ...(originalOptions.plugin ? { plugin: mapValue(originalOptions.plugin) } : {}),
    ...(originalOptions.app ? { app: bindApplication(originalOptions.app) } : {}),
    db,
    context: originalOptions.context ? bindContext(originalOptions.context) : safeContext,
    httpContext: originalOptions.httpContext ? bindContext(originalOptions.httpContext) : safeContext,
  };
}
