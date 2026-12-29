import { Op, type Context } from '@tego/server';

import { TENANT_ENABLED_MODES, TENANT_INHERITED_MODE } from '../constants';
import { translateTenantError } from '../locale';
import { assertTenantViewConfiguration } from './tenant-view';

type TenantFilterContext = {
  state?: Context['state'];
  action?: Pick<Context['action'], 'actionName' | 'params' | 'mergeParams'>;
  body?: any;
  transaction?: Context['transaction'];
};

type TenantFilterCollection = {
  options?: {
    tenancy?: string;
    legacyDataTenantIds?: Array<string | number>;
    [key: string]: any;
  };
  [key: string]: any;
};

const READ_ACTIONS = ['list', 'get', 'count', 'export', 'aggregate'];
const WRITE_FILTER_ACTIONS = ['update', 'destroy'];
const NEVER_MATCH_TENANT_FILTER = { id: -1 };

function isEmptyPlainObject(value: any) {
  return value && typeof value === 'object' && !Array.isArray(value) && Reflect.ownKeys(value).length === 0;
}

function stripTenantFilter(filter: any): any {
  if (!filter || typeof filter !== 'object') {
    return filter;
  }

  if (Array.isArray(filter)) {
    return filter.map(stripTenantFilter);
  }

  const next: Record<PropertyKey, any> = {};
  for (const key of Reflect.ownKeys(filter)) {
    if (typeof key === 'string' && (key === 'tenantId' || key.startsWith('tenantId.'))) {
      continue;
    }
    next[key] = stripTenantFilter(filter[key]);
  }

  for (const key of ['$and', '$or']) {
    if (Array.isArray(next[key])) {
      next[key] = next[key].filter((item: any) => !isEmptyPlainObject(item));
      if (next[key].length === 0) {
        delete next[key];
      }
    }
  }

  return next;
}

function canReadLegacyData(tenantId: string | number, legacyDataTenantIds?: Array<string | number>) {
  return (legacyDataTenantIds || []).some((item) => `${item}` === `${tenantId}`);
}

function buildTenantFilter(tenantId: string | number, includeLegacyData = false) {
  if (!includeLegacyData) {
    return { tenantId };
  }

  return {
    $or: [{ tenantId }, { tenantId: null }],
  };
}

function buildInheritedTenantFilter(tenantIds: Array<string | number>, includeLegacyData = false) {
  const tenantFilter = { tenantId: { $in: tenantIds } };

  if (!includeLegacyData) {
    return tenantFilter;
  }

  return {
    $or: [tenantFilter, { tenantId: null }],
  };
}

function appendTenantFilter(original: any, tenantFilter: any) {
  const sanitizedOriginal = stripTenantFilter(original);

  if (!sanitizedOriginal || isEmptyPlainObject(sanitizedOriginal)) {
    return tenantFilter;
  }

  return {
    $and: [sanitizedOriginal, tenantFilter],
  };
}

function cloneIncludes(includes: any): any[] {
  return (Array.isArray(includes) ? includes : includes ? [includes] : []).map((include) => ({
    ...include,
    ...(include.include ? { include: cloneIncludes(include.include) } : {}),
  }));
}

function getOrCreateAssociationInclude(includes: any[], name: string) {
  let include = includes.find((item) => {
    const includeAssociation = item.association;
    return (typeof includeAssociation === 'string' ? includeAssociation : includeAssociation?.as) === name;
  });

  if (!include) {
    include = { association: name };
    includes.push(include);
  }

  // A newly added tenant include must not filter its parent. Preserve explicit or where-derived
  // required semantics already supplied by trusted filters and authorization scopes.
  if (include.required === undefined && !include.where) {
    include.required = false;
  }
  if (include.include) {
    include.include = cloneIncludes(include.include);
  }
  return include;
}

function buildAssociationWhere(collection: TenantFilterCollection, filter: any) {
  const queryOptions = collection.repository?.buildQueryOptions?.({ filter });
  if (!queryOptions || !Object.hasOwn(queryOptions, 'where')) {
    throw new Error('Unable to build tenant association visibility filter');
  }

  return queryOptions.where;
}

function getAssociationTarget(collection: TenantFilterCollection, associationName: string) {
  const association = collection.model?.associations?.[associationName];
  if (!association) return undefined;

  const db = collection.db;
  return db?.modelCollection?.get(association.target) ?? db?.getCollection?.(association.target?.name);
}

function getAssociationPaths(options: Record<string, any>, collection: TenantFilterCollection) {
  const candidates = [
    ...(Array.isArray(options.appends)
      ? options.appends
      : typeof options.appends === 'string'
        ? options.appends.split(',')
        : []),
    ...(Array.isArray(options.fields)
      ? options.fields
      : typeof options.fields === 'string'
        ? options.fields.split(',')
        : []),
  ];
  const paths = new Set<string>();

  const addAssociationPrefix = (start: TenantFilterCollection, parts: string[], prefix: string[] = []) => {
    let current = start;
    const path = [...prefix];
    for (const part of parts) {
      const target = getAssociationTarget(current, part);
      if (!target) break;
      path.push(part);
      paths.add(path.join('.'));
      current = target;
    }
    return { current, path, complete: path.length - prefix.length === parts.length };
  };

  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue;
    const path = candidate.trim().split('(')[0];
    if (!path) continue;

    addAssociationPrefix(collection, path.split('.'));
  }

  const visitFilter = (current: TenantFilterCollection, filter: any, prefix: string[] = [], depth = 0) => {
    if (depth > 32 || !filter || typeof filter !== 'object') return;
    if (Array.isArray(filter)) {
      filter.forEach((item) => visitFilter(current, item, prefix, depth + 1));
      return;
    }

    for (const [key, value] of Object.entries(filter)) {
      if (key === '$and' || key === '$or' || key === '$not') {
        visitFilter(current, value, prefix, depth + 1);
        continue;
      }
      if (key.startsWith('$')) continue;

      const resolved = addAssociationPrefix(current, key.split('.'), prefix);
      if (resolved.path.length > prefix.length && resolved.complete) {
        visitFilter(resolved.current, value, resolved.path, depth + 1);
      }
    }
  };
  visitFilter(collection, options.filter);

  return [...paths];
}

/** Adds visibility filters for tenant-aware targets explicitly requested through appends/fields. */
export function applyTenantAssociationFilters<TOptions extends Record<string, any>>(
  options: TOptions,
  collection: TenantFilterCollection,
  state: TenantFilterContext['state'],
  context?: TenantFilterContext,
): TOptions {
  const paths = getAssociationPaths(options, collection);
  if (!paths.length) return options;

  const tenantId = getTenantId(state);
  let includes: any[] | undefined;
  const appliedPaths = new Set<string>();
  for (const path of paths) {
    const parts = path.split('.');
    let current = collection;
    for (let index = 0; index < parts.length; index++) {
      const target = getAssociationTarget(current, parts[index]);
      if (!target) break;

      assertTenantViewConfiguration(context, target);
      const mode = target.options?.tenancy;
      const associationPath = parts.slice(0, index + 1).join('.');
      if (TENANT_ENABLED_MODES.includes(mode) && !appliedPaths.has(associationPath)) {
        let targetFilter: any;
        if (tenantId == null) {
          targetFilter = { tenantId: { $in: [] } };
        } else {
          const legacyTenantIds = state?.workflowExcludeLegacyData
            ? []
            : Array.isArray(target.options?.legacyDataTenantIds)
              ? target.options.legacyDataTenantIds
              : [];
          const includeLegacyData = canReadLegacyData(tenantId, legacyTenantIds);
          targetFilter =
            mode === TENANT_INHERITED_MODE
              ? buildInheritedTenantFilter([tenantId, ...(state?.currentTenantDescendantIds || [])], includeLegacyData)
              : buildTenantFilter(tenantId, includeLegacyData);
        }

        includes ??= cloneIncludes(options.include);
        let nestedIncludes = includes;
        let parent = collection;
        let targetInclude: any;
        for (let pathIndex = 0; pathIndex <= index; pathIndex++) {
          const pathAssociation = getAssociationTarget(parent, parts[pathIndex]);
          targetInclude = getOrCreateAssociationInclude(nestedIncludes, parts[pathIndex]);
          if (pathIndex < index) {
            targetInclude.include ??= [];
            nestedIncludes = targetInclude.include;
          }
          parent = pathAssociation;
        }

        const targetWhere = buildAssociationWhere(target, targetFilter);
        targetInclude.where = targetInclude.where ? { [Op.and]: [targetInclude.where, targetWhere] } : targetWhere;
        appliedPaths.add(associationPath);
      }

      current = target;
    }
  }

  return includes ? { ...options, include: includes } : options;
}

function associationValue(record: any, name: string) {
  if (typeof record?.get === 'function') return record.get(name);
  if (record?.dataValues && Object.hasOwn(record.dataValues, name)) return record.dataValues[name];
  return record?.[name];
}

function setAssociationValue(record: any, name: string, value: any) {
  if (typeof record?.setDataValue === 'function') record.setDataValue(name, value);
  else if (record?.dataValues && Object.hasOwn(record.dataValues, name)) record.dataValues[name] = value;
  else if (record && typeof record === 'object') record[name] = value;
}

function associationRecordId(record: any, target: TenantFilterCollection) {
  const key = target.model?.primaryKeyAttribute;
  const id = key ? associationValue(record, key) : undefined;
  return typeof id === 'string' || typeof id === 'number' ? id : undefined;
}

function canReadAssociationRecord(
  record: any,
  target: TenantFilterCollection,
  state: TenantFilterContext['state'],
  ownership?: Map<TenantFilterCollection, Map<string, any>>,
) {
  const tenantId = getTenantId(state);
  if (tenantId == null) return false;
  let owner = associationValue(record, 'tenantId');
  if (owner === undefined) {
    const id = associationRecordId(record, target);
    if (id === undefined) return false;
    owner = ownership?.get(target)?.get(String(id));
  }
  if (owner === undefined) return false;
  if (owner === null)
    return !state?.workflowExcludeLegacyData && canReadLegacyData(tenantId, target.options?.legacyDataTenantIds);
  const readableTenantIds =
    target.options?.tenancy === TENANT_INHERITED_MODE
      ? [tenantId, ...(state?.currentTenantDescendantIds || [])]
      : [tenantId];
  return readableTenantIds.some((id) => `${id}` === `${owner}`);
}

/** Defense in depth for runtimes that ignore repositoryQueryOptions.includes; skips equal immutable associations. */
export async function filterTenantAssociationRows(ctx: TenantFilterContext, collection?: TenantFilterCollection) {
  if (!collection || !ctx.action || !ctx.body) return;
  const paths = getAssociationPaths(ctx.action.params || {}, collection);
  if (!paths.length) return;

  const payload = Object.hasOwn(ctx.body, 'data') ? ctx.body.data : ctx.body;
  const roots = Array.isArray(payload) ? payload : payload == null ? [] : [payload];
  const pending = new Map<TenantFilterCollection, Set<string | number>>();
  const ownership = new Map<TenantFilterCollection, Map<string, any>>();
  const collectPath = (record: any, current: TenantFilterCollection, parts: string[], index: number) => {
    if (!record || typeof record !== 'object' || index >= parts.length) return;
    const target = getAssociationTarget(current, parts[index]);
    if (!target) return;
    const value = associationValue(record, parts[index]);
    for (const row of Array.isArray(value) ? value : value == null ? [] : [value]) {
      if (TENANT_ENABLED_MODES.includes(target.options?.tenancy) && associationValue(row, 'tenantId') === undefined) {
        const id = associationRecordId(row, target);
        if (id !== undefined) {
          if (!pending.has(target)) pending.set(target, new Set());
          pending.get(target).add(id);
        }
      }
      collectPath(row, target, parts, index + 1);
    }
  };
  if (getTenantId(ctx.state) != null) {
    for (const path of paths) for (const root of roots) collectPath(root, collection, path.split('.'), 0);
  }
  // Verify omitted ownership once per target without adding private fields to the public projection.
  // 按目标表批量补证被省略的归属字段，不向公开投影补返私有字段。
  for (const [target, keys] of pending) {
    const model = target.model;
    if (!model?.findAll) continue;
    const key = model.primaryKeyAttribute;
    const transaction = ctx.transaction?.sequelize === model.sequelize ? ctx.transaction : undefined;
    const rows = await model.findAll({
      attributes: [key, 'tenantId'],
      where: { [key]: { [Op.in]: [...keys] } },
      raw: true,
      transaction,
    });
    const verified = new Map<string, any>();
    for (const row of rows) {
      const id = associationRecordId(row, target);
      const owner = associationValue(row, 'tenantId');
      if (id !== undefined && owner !== undefined) verified.set(String(id), owner);
    }
    ownership.set(target, verified);
  }
  const filterPath = (record: any, current: TenantFilterCollection, parts: string[], index: number) => {
    if (!record || typeof record !== 'object' || index >= parts.length) return;
    const name = parts[index];
    const target = getAssociationTarget(current, name);
    if (!target) return;
    const value = associationValue(record, name);
    const rows = Array.isArray(value) ? value : value == null ? [] : [value];
    const visible = TENANT_ENABLED_MODES.includes(target.options?.tenancy)
      ? rows.filter((row) => canReadAssociationRecord(row, target, ctx.state, ownership))
      : rows;
    if (visible.length !== rows.length)
      setAssociationValue(record, name, Array.isArray(value) ? visible : (visible[0] ?? null));
    for (const row of visible) filterPath(row, target, parts, index + 1);
  };

  for (const path of paths) {
    const parts = path.split('.');
    for (const root of roots) filterPath(root, collection, parts, 0);
  }
}

export function isTenantReadAction(actionName: string) {
  return READ_ACTIONS.includes(actionName);
}

export function applyUnassignedTenantReadFilter(ctx: TenantFilterContext) {
  if (!ctx.action || !isTenantReadAction(ctx.action.actionName)) {
    return;
  }
  const tenantParams = {
    filter: appendTenantFilter(ctx.action.params?.filter, { tenantId: null }),
  };
  ctx.action.mergeParams(tenantParams);
  ctx.action.params.filter = tenantParams.filter;
}

export function applyLegacyTenantClaim(ctx: TenantFilterContext) {
  const tenantId = getTenantId(ctx.state);
  if (tenantId == null || !ctx.action) {
    throw new Error(translateTenantError(ctx, 'tenantContextRequired'));
  }

  const tenantParams = {
    filter: appendTenantFilter(ctx.action.params?.filter, { tenantId: null }),
    values: {
      ...ctx.action.params?.values,
      tenantId,
    },
  };
  ctx.action.mergeParams(tenantParams);
  ctx.action.params.filter = tenantParams.filter;
  ctx.action.params.values = tenantParams.values;
}

function appendFilter(original: any, tenantId: string | number, includeLegacyData = false) {
  return appendTenantFilter(original, buildTenantFilter(tenantId, includeLegacyData));
}

function appendInheritedFilter(original: any, tenantIds: Array<string | number>, includeLegacyData = false) {
  return appendTenantFilter(original, buildInheritedTenantFilter(tenantIds, includeLegacyData));
}

function appendTenantValue(values: any, tenantId: string | number) {
  if (Array.isArray(values)) {
    return values.map((item) => ({
      ...item,
      tenantId,
    }));
  }

  return {
    ...values,
    tenantId,
  };
}

function omitTenantValue(values: any) {
  if (!values || typeof values !== 'object') {
    return values;
  }

  if (Array.isArray(values)) {
    return values.map(omitTenantValue);
  }

  const { tenantId, ...rest } = values;
  return rest;
}

function getTenantId(state: TenantFilterContext['state']) {
  return state?.currentTenant?.id ?? state?.currentTenantId;
}

function buildTenantParams(
  actionName: string,
  params: any,
  state: TenantFilterContext['state'],
  tenancyMode?: string,
  context?: TenantFilterContext,
) {
  const tenantId = getTenantId(state);
  if (tenantId == null) {
    if (READ_ACTIONS.includes(actionName) || WRITE_FILTER_ACTIONS.includes(actionName)) {
      return actionName === 'update'
        ? {
            filter: NEVER_MATCH_TENANT_FILTER,
            values: omitTenantValue(params?.values),
          }
        : {
            filter: NEVER_MATCH_TENANT_FILTER,
          };
    }

    if (actionName === 'create') {
      throw new Error(translateTenantError(context, 'tenantContextRequired'));
    }

    return {};
  }

  const includeLegacyData = canReadLegacyData(tenantId, state?.currentLegacyDataTenantIds);
  let tenantParams: Record<string, any> | null = null;

  if (READ_ACTIONS.includes(actionName)) {
    if (tenancyMode === TENANT_INHERITED_MODE) {
      const descendantIds: Array<string | number> = state?.currentTenantDescendantIds || [];
      const allIds = [tenantId, ...descendantIds];
      tenantParams = {
        filter: appendInheritedFilter(params?.filter, allIds, includeLegacyData),
      };
    } else {
      tenantParams = {
        filter: appendFilter(params?.filter, tenantId, includeLegacyData),
      };
    }
  }

  if (WRITE_FILTER_ACTIONS.includes(actionName)) {
    if (tenancyMode === TENANT_INHERITED_MODE) {
      const descendantIds: Array<string | number> = state?.currentTenantDescendantIds || [];
      const allIds = [tenantId, ...descendantIds];
      tenantParams = {
        filter: appendInheritedFilter(params?.filter, allIds),
      };
    } else {
      tenantParams = {
        filter: appendFilter(params?.filter, tenantId),
      };
    }
  }

  if (actionName === 'update') {
    tenantParams = {
      ...tenantParams,
      values: omitTenantValue(params?.values),
    };
  }

  if (actionName === 'create') {
    tenantParams = {
      values: appendTenantValue(params?.values, tenantId),
    };
  }

  return tenantParams;
}

/**
 * Returns repository options with the tenant predicate/value merged for a tenant-aware collection.
 */
export function applyTenantFilterToContext<TOptions extends Record<string, any>>(
  context: Pick<TenantFilterContext, 'state'>,
  collection: TenantFilterCollection,
  actionName: string,
  options: TOptions,
) {
  const tenancyMode = collection?.options?.tenancy;
  if (!TENANT_ENABLED_MODES.includes(tenancyMode as any)) {
    return applyTenantAssociationFilters(options, collection, context?.state, context);
  }

  const state = {
    ...context?.state,
    currentTenancyMode: tenancyMode,
    currentLegacyDataTenantIds: collection?.options?.legacyDataTenantIds ?? context?.state?.currentLegacyDataTenantIds,
  };
  const tenantParams = buildTenantParams(actionName, options, state, tenancyMode, context);

  if (!tenantParams) {
    return options;
  }

  return applyTenantAssociationFilters(
    {
      ...options,
      ...tenantParams,
    },
    collection,
    state,
    context,
  );
}

/**
 * Applies the current request tenant context to resource action params in-place.
 */
export function applyTenantFilter(
  ctx: TenantFilterContext,
  collection?: TenantFilterCollection,
  applyRootFilter = true,
) {
  const tenantId = getTenantId(ctx.state);
  if (!ctx.action) {
    return;
  }

  const { actionName, params } = ctx.action;
  const tenancyMode = ctx.state.currentTenancyMode;
  const tenantParams =
    applyRootFilter && (tenantId != null || TENANT_ENABLED_MODES.includes(tenancyMode as any))
      ? buildTenantParams(actionName, params, ctx.state, tenancyMode, ctx)
      : null;

  if (tenantParams) {
    ctx.action.mergeParams(tenantParams);
    if ('filter' in tenantParams) {
      ctx.action.params.filter = tenantParams.filter;
    }
    if ('values' in tenantParams) {
      ctx.action.params.values = tenantParams.values;
    }
  }

  if (collection) {
    const currentRepositoryOptions = ctx.state.repositoryQueryOptions || {};
    const associationParams = applyTenantAssociationFilters(
      {
        ...ctx.action.params,
        include: currentRepositoryOptions.include,
      },
      collection,
      ctx.state,
      ctx,
    );
    if (associationParams.include !== currentRepositoryOptions.include) {
      ctx.state.repositoryQueryOptions = {
        ...currentRepositoryOptions,
        include: associationParams.include,
      };
    }
    delete ctx.action.params.include;
  }
}

export default applyTenantFilter;
