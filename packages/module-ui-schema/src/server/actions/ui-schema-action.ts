import { ActionParams, Context, Op } from '@tego/server';

import lodash from 'lodash';

import UiSchemaRepository, { GetJsonSchemaOptions, GetPropertiesOptions } from '../repository';
import {
  resolveAssociationDisplayDefaults,
  sanitizeAssociationDefaults as sanitizeAssociationDefaultValues,
} from '../utils/sanitize-association-defaults';

const getRepositoryFromCtx = (ctx: Context) => {
  const repo = ctx.db.getCollection('uiSchemas').repository as UiSchemaRepository;
  repo.setCache(ctx.cache);
  return repo;
};

const sanitizeAssociationDefaults = async (ctx: Context, schema: any) => {
  let dataSource = 'main';
  const uid = ctx.action.params.resourceIndex;
  const paths = ctx.db.getCollection('uiSchemaTreePath')?.model;
  // Async subtree responses (especially getProperties) omit their ancestors' source configuration.
  // 异步子树响应（尤其 getProperties）不包含祖先的数据源配置，须从存储的路径恢复。
  if (typeof uid === 'string' && paths) {
    const ancestors = await paths.findAll({
      where: { descendant: uid },
      attributes: ['ancestor'],
      order: [['depth', 'ASC']],
    });
    if (ancestors.length) {
      const records = await ctx.db.getCollection('uiSchemas').model.findAll({
        where: { 'x-uid': { [Op.in]: ancestors.map((path) => path.get('ancestor')) } },
        attributes: ['x-uid', 'schema'],
      });
      const byId = new Map(records.map((record) => [record.get('x-uid'), record.getDataValue('schema')]));
      for (const path of ancestors) {
        const node = byId.get(path.get('ancestor'));
        const source = node?.['x-decorator-props']?.dataSource || node?.['x-component-props']?.dataSource;
        if (typeof source === 'string' && source) {
          dataSource = source;
          break;
        }
      }
    }
  }
  const displayDefaults: Parameters<typeof resolveAssociationDisplayDefaults>[0] = [];
  const result = sanitizeAssociationDefaultValues(
    schema,
    ctx.db,
    (key) => ctx.tego?.dataSourceManager?.dataSources.get(key)?.collectionManager,
    dataSource,
    (input) => displayDefaults.push(input),
  );
  await resolveAssociationDisplayDefaults(displayDefaults, async (source, collection, key, value) => {
    const readContext = Object.create(ctx) as Context;
    Object.defineProperties(readContext, {
      state: { value: { ...ctx.state }, writable: true, configurable: true },
      body: { value: undefined, writable: true, configurable: true },
      get: {
        value: (name: string) => (name.toLowerCase() === 'x-data-source' ? source : ctx.get(name)),
        configurable: true,
      },
    });
    if (source !== 'main') {
      // Use the public source dispatcher, which installs the external source's ACL and tenant chain.
      // Never execute an external collection through a same-named main resource.
      const selectedSource = ctx.tego?.dataSourceManager?.dataSources.get(source);
      if (!selectedSource?.resourceManager) return undefined;
      const request = Object.create(ctx.request);
      Object.defineProperties(request, {
        path: { value: `/${collection}:list` },
        method: { value: 'GET' },
        querystring: {
          value: new URLSearchParams({ paginate: 'false', filter: JSON.stringify({ [key]: value }) }).toString(),
        },
        body: { value: undefined },
      });
      Object.defineProperty(readContext, 'request', { value: request });
      try {
        await ctx.tego.dataSourceManager.middleware()(readContext, async () => undefined);
      } catch (error) {
        if ([401, 403, 404].includes(error.status || error.statusCode)) return undefined;
        throw error;
      }
      const rows = Array.isArray(readContext.body) ? readContext.body : [];
      return rows.find((row) => String(row[key]) === String(value));
    }
    // Collection resources are normally defined lazily by the HTTP router. This internal read must not
    // depend on whether a user has visited the target collection before loading the schema.
    if (!ctx.resourcer.isDefined(collection)) ctx.resourcer.define({ name: collection });
    const action = ctx.resourcer.getAction(collection, 'list').clone();
    action.setContext(readContext);
    action.actionName = 'list';
    action.resourceName = collection;
    action.sourceId = undefined;
    action.resourceOf = undefined;
    action.mergeParams({ paginate: false, filter: { [key]: value } });
    readContext.action = action;
    try {
      await action.execute(readContext, async () => undefined);
    } catch (error) {
      if ([401, 403, 404].includes(error.status || error.statusCode)) return undefined;
      throw error;
    }
    const rows = Array.isArray(readContext.body) ? readContext.body : [];
    return rows.find((row) => String(row[key]) === String(value));
  });
  return result;
};

const callRepositoryMethod = (method, paramsKey: 'resourceIndex' | 'values', optionsBuilder?, responseBuilder?) => {
  return async (ctx, next) => {
    const params = lodash.get(ctx.action.params, paramsKey);
    const options = optionsBuilder ? optionsBuilder(ctx.action.params) : {};

    const repository = getRepositoryFromCtx(ctx);
    const returnValue = await repository[method](params, options);
    const responseValue = responseBuilder ? await responseBuilder(ctx, returnValue) : returnValue;

    ctx.body = responseValue || {
      result: 'ok',
    };

    await next();
  };
};

function parseInsertAdjacentValues(values) {
  if (lodash.has(values, 'schema')) {
    return values;
  }

  return { schema: values, wrap: null };
}

export const uiSchemaActions = {
  getJsonSchema: callRepositoryMethod(
    'getJsonSchema',
    'resourceIndex',
    (params: ActionParams) => {
      const includeAsyncNode = params?.includeAsyncNode;
      return {
        readFromCache: !includeAsyncNode,
        includeAsyncNode,
      } as GetJsonSchemaOptions;
    },
    sanitizeAssociationDefaults,
  ),

  getProperties: callRepositoryMethod(
    'getProperties',
    'resourceIndex',
    () =>
      ({
        readFromCache: true,
      }) as GetPropertiesOptions,
    sanitizeAssociationDefaults,
  ),
  insert: callRepositoryMethod('insert', 'values'),
  insertNewSchema: callRepositoryMethod('insertNewSchema', 'values'),
  remove: callRepositoryMethod('remove', 'resourceIndex'),
  patch: callRepositoryMethod('patch', 'values'),
  batchPatch: callRepositoryMethod('batchPatch', 'values'),
  clearAncestor: callRepositoryMethod('clearAncestor', 'resourceIndex'),

  async insertAdjacent(ctx: Context, next) {
    const { resourceIndex, position, values, removeParentsIfNoChildren, breakRemoveOn } = ctx.action.params;
    const repository = getRepositoryFromCtx(ctx);

    const { schema, wrap } = parseInsertAdjacentValues(values);

    ctx.body = await repository.insertAdjacent(position, resourceIndex, schema, {
      removeParentsIfNoChildren,
      breakRemoveOn,
      wrap,
    });

    await next();
  },

  insertBeforeBegin: insertPositionActionBuilder('beforeBegin'),
  insertAfterBegin: insertPositionActionBuilder('afterBegin'),
  insertBeforeEnd: insertPositionActionBuilder('beforeEnd'),
  insertAfterEnd: insertPositionActionBuilder('afterEnd'),

  async saveAsTemplate(ctx: Context, next) {
    const { filterByTk, values } = ctx.action.params;
    const db = ctx.db;
    const transaction = await db.sequelize.transaction();
    try {
      await db.getRepository('uiSchemaTemplates').create({
        values: {
          ...values,
          uid: filterByTk,
        },
        transaction,
      });
      await getRepositoryFromCtx(ctx).clearAncestor(filterByTk, { transaction });
      ctx.body = {
        result: 'ok',
      };
      await transaction.commit();
    } catch (error) {
      await transaction.rollback();
      throw error;
    }
    await next();
  },
};

function insertPositionActionBuilder(position: 'beforeBegin' | 'afterBegin' | 'beforeEnd' | 'afterEnd') {
  return async function (ctx: Context, next) {
    const { resourceIndex, values, removeParentsIfNoChildren, breakRemoveOn } = ctx.action.params;
    const repository = getRepositoryFromCtx(ctx);
    const { schema, wrap } = parseInsertAdjacentValues(values);

    ctx.body = await repository.insertAdjacent(position, resourceIndex, schema, {
      removeParentsIfNoChildren,
      breakRemoveOn,
      wrap,
    });
    await next();
  };
}
