import { Op } from 'sequelize';

function currentUserId(ctx) {
  const userId = ctx.state.currentUser?.id;
  if (userId == null) return ctx.throw(401);
  return userId;
}

function associationName(include) {
  return typeof include?.association === 'string' ? include.association : include?.association?.as;
}

function listPaths(value) {
  const items = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : [];
  return items.filter((item) => typeof item === 'string').map((item) => item.trim().split('(')[0]);
}

function cloneIncludes(value) {
  const includes = Array.isArray(value) ? value : value ? [value] : [];
  return includes.map((include) => ({
    ...include,
    ...(include.include ? { include: cloneIncludes(include.include) } : {}),
  }));
}

function getOrCreateInclude(includes, name) {
  let include = includes.find((item) => associationName(item) === name);
  if (!include) {
    include = { association: name };
    includes.push(include);
  }
  return include;
}

function applyParticipantFilter(include, userId) {
  include.required = false;
  include.where = include.where ? { [Op.and]: [include.where, { userId }] } : { userId };
}

function scopeRequestedAssociation(includes, path, userId) {
  let currentIncludes = includes;
  for (const name of path) {
    const include = getOrCreateInclude(currentIncludes, name);
    if (name === 'records' || name === 'carbonCopies') {
      applyParticipantFilter(include, userId);
    }
    if (name !== path[path.length - 1]) {
      include.include = cloneIncludes(include.include);
      currentIncludes = include.include;
    }
  }
}

function filterParticipantRows(value, userId, seen = new WeakSet()) {
  if (!value || typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);

  const dataValues = value.dataValues;
  const entries = Object.entries(dataValues || value);
  for (const [name, child] of entries) {
    if (name === 'records' || name === 'carbonCopies') {
      if (!Array.isArray(child)) continue;
      const rows = child.filter((row) => (typeof row?.get === 'function' ? row.get('userId') : row?.userId) === userId);
      if (typeof value.setDataValue === 'function') {
        value.setDataValue(name, rows);
      } else {
        value[name] = rows;
      }
      rows.forEach((row) => filterParticipantRows(row, userId, seen));
      continue;
    }
    filterParticipantRows(child, userId, seen);
  }
}

export function approvalParticipantFilter(ctx) {
  const userId = currentUserId(ctx);

  return {
    $or: [{ createdById: userId }, { records: { userId } }, { carbonCopies: { userId } }],
  };
}

export function approvalChildParticipantFilter(ctx) {
  return { userId: currentUserId(ctx) };
}

export function approvalExecutionParticipantFilter(ctx) {
  const userId = currentUserId(ctx);

  return {
    $or: [
      { approval: { createdById: userId } },
      { approval: { records: { userId } } },
      { approval: { carbonCopies: { userId } } },
    ],
  };
}

export function approvalApplicantFilter(ctx) {
  const userId = currentUserId(ctx);

  return { createdById: userId };
}

/** Limits expanded child rows to the current recipient, alongside tenant visibility filters. */
export function applyApprovalParticipantAssociationFilters(ctx) {
  const userId = currentUserId(ctx);
  const params = ctx.action?.params || {};
  const requested = [...listPaths(params.appends), ...listPaths(params.fields)].map((path) => path.split('.'));
  const requestedPaths = requested.flatMap((parts) =>
    parts.flatMap((name, index) => (name === 'records' || name === 'carbonCopies' ? [parts.slice(0, index + 1)] : [])),
  );
  if (!requestedPaths.length) return;

  const currentOptions = ctx.state.repositoryQueryOptions || {};
  const includes = cloneIncludes(currentOptions.include);
  for (const path of requestedPaths) {
    scopeRequestedAssociation(includes, path, userId);
  }
  ctx.state.repositoryQueryOptions = { ...currentOptions, include: includes };
}

/** Removes non-participant child rows from expanded responses, including on Core versions that ignore repository includes. */
export function filterApprovalParticipantAssociationRows(ctx) {
  filterParticipantRows(ctx.body, currentUserId(ctx));
}
