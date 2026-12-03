import type { Context, Next } from '@tego/server';

const statusAssociations: Record<string, Record<string, string> | undefined> = {
  users: {
    statusInfo: 'status',
    previousStatusInfo: 'previousStatus',
  },
  userStatusHistories: {
    fromStatusInfo: 'fromStatus',
    toStatusInfo: 'toStatus',
  },
};

type StatusAssociationFilterNode = {
  associations: Map<string, string>;
  children: Map<string, StatusAssociationFilterNode>;
};

const createFilterNode = (): StatusAssociationFilterNode => ({
  associations: new Map(),
  children: new Map(),
});

function captureStatusAssociationFilters(db: Context['db'], rootCollectionName: string, paths: unknown[]) {
  const root = createFilterNode();
  for (const path of paths) {
    if (typeof path !== 'string') continue;
    const segments = path
      .split('.')
      .map((segment) => segment.split('(')[0])
      .filter(Boolean);
    let collection = db.getCollection(rootCollectionName);
    let node = root;
    for (const segment of segments) {
      const field = collection?.getField(segment);
      const foreignKey = statusAssociations[collection?.name ?? '']?.[segment];
      if (foreignKey && field?.target === 'userStatuses') {
        node.associations.set(segment, foreignKey);
        break;
      }
      const targetName = field?.target;
      if (typeof targetName !== 'string') break;
      const target = db.getCollection(targetName);
      if (!target) break;
      let child = node.children.get(segment);
      if (!child) {
        child = createFilterNode();
        node.children.set(segment, child);
      }
      node = child;
      collection = target;
    }
  }
  return root;
}

function hasStatusAssociationFilters(node: StatusAssociationFilterNode): boolean {
  return node.associations.size > 0 || [...node.children.values()].some(hasStatusAssociationFilters);
}

export const filterUserStatusAssociationReadScope = async (ctx: Context, next: Next) => {
  const { associatedName, resourceName, actionName, appends, fields } = ctx.action.params;
  if (!['list', 'get'].includes(actionName)) return next();

  // Resolve association targets from registered server metadata, not client-supplied scope data.
  const associatedField = associatedName ? ctx.db.getCollection(associatedName)?.getField(resourceName) : undefined;
  const collectionName = associatedName ? associatedField?.target : resourceName;
  if (typeof collectionName !== 'string' || !ctx.db.getCollection(collectionName)) return next();
  const requestedPaths = [appends, fields].flatMap((value) => (Array.isArray(value) ? value : []));
  const filterTree = captureStatusAssociationFilters(ctx.db, collectionName, requestedPaths);
  if (!hasStatusAssociationFilters(filterTree)) return next();

  const permission = ctx.tego.acl.can({
    role: ctx.state.currentRole,
    resource: 'userStatuses',
    action: 'list',
  });
  const visibleStatusKeys = new Set<string>();
  let visibleStatusFields: Set<string> | undefined;
  if (permission) {
    const aclParams = ctx.tego.acl.filterParams(ctx, 'userStatuses', permission.params || {});
    const { filter = {}, fields } = await ctx.tego.acl.parseJsonTemplate(aclParams, ctx);
    if (Array.isArray(fields)) visibleStatusFields = new Set(fields);
    const statuses = await ctx.db.getRepository('userStatuses').find({ filter, fields: ['key'] });
    for (const { key } of statuses) visibleStatusKeys.add(String(key));
  }
  await next();

  const filterRow = (row: any, node: StatusAssociationFilterNode) => {
    if (!row || typeof row !== 'object') return row;
    const result = typeof row.toJSON === 'function' ? row.toJSON() : { ...row };
    for (const [association, foreignKey] of node.associations) {
      if (
        result[association] != null &&
        !visibleStatusKeys.has(String(result[association].key ?? result[foreignKey]))
      ) {
        delete result[association];
      } else if (result[association] != null && visibleStatusFields) {
        result[association] = Object.fromEntries(
          Object.entries(result[association]).filter(([field]) => visibleStatusFields!.has(field)),
        );
      }
    }
    for (const [association, child] of node.children) {
      const nested = result[association];
      if (Array.isArray(nested)) result[association] = nested.map((item) => filterRow(item, child));
      else if (nested && typeof nested === 'object') result[association] = filterRow(nested, child);
    }
    return result;
  };

  const rowsKey = Array.isArray(ctx.body?.rows) ? 'rows' : 'data';
  const rows = ctx.body?.[rowsKey];
  if (Array.isArray(rows)) ctx.body[rowsKey] = rows.map((row) => filterRow(row, filterTree));
  else if (rows && typeof rows === 'object') ctx.body[rowsKey] = filterRow(rows, filterTree);
  else if (typeof ctx.body?.toJSON === 'function') ctx.body = filterRow(ctx.body, filterTree);
};
