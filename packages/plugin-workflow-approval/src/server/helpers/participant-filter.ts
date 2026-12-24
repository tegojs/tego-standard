import { Op } from 'sequelize';

import { COLLECTION_NAME_APPROVAL_CARBON_COPY } from '../../common/constants';

function currentUserId(ctx) {
  const userId = ctx.state.currentUser?.id;
  if (userId == null) return ctx.throw(401);
  return userId;
}

function responseModel(ctx) {
  const [collection, ...associations] = (ctx.action?.resourceName || '').split('.');
  let model = ctx.db?.getCollection?.(collection)?.model;
  for (const name of associations) model = model?.associations?.[name]?.target;
  return model;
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

function scopeRequestedAssociation(includes, path, userId, model) {
  let currentIncludes = includes;
  for (const [index, name] of path.entries()) {
    const association = model?.associations?.[name];
    if (!association) return;
    const include = getOrCreateInclude(currentIncludes, name);
    const targetName = association.target?.name;
    if (
      (name === 'records' && targetName === 'approvalRecords') ||
      (name === 'carbonCopies' && targetName === COLLECTION_NAME_APPROVAL_CARBON_COPY)
    ) {
      applyParticipantFilter(include, userId);
    }
    if (index < path.length - 1) {
      include.include = cloneIncludes(include.include);
      currentIncludes = include.include;
    }
    model = association.target;
  }
}

function filterParticipantRows(value, userId, model, seen = new WeakSet()) {
  if (!value || typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    value.forEach((row) => filterParticipantRows(row, userId, model, seen));
    return;
  }

  const data = value.dataValues || value;
  for (const [name, association] of Object.entries(model?.associations || {}) as Array<[string, any]>) {
    const child = data[name];
    if (!child) continue;
    const targetName = association.target?.name;
    const participantAssociation =
      (name === 'records' && targetName === 'approvalRecords') ||
      (name === 'carbonCopies' && targetName === COLLECTION_NAME_APPROVAL_CARBON_COPY);
    if (participantAssociation && Array.isArray(child)) {
      const rows = child.filter(
        (row) => String(typeof row?.get === 'function' ? row.get('userId') : row?.userId) === String(userId),
      );
      if (typeof value.setDataValue === 'function') value.setDataValue(name, rows);
      else value[name] = rows;
      filterParticipantRows(rows, userId, association.target, seen);
    } else {
      filterParticipantRows(child, userId, association.target, seen);
    }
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
  const model = responseModel(ctx);
  for (const path of requestedPaths) {
    scopeRequestedAssociation(includes, path, userId, model);
  }
  ctx.state.repositoryQueryOptions = { ...currentOptions, include: includes };
}

/** Removes non-participant child rows from expanded responses, including on Core versions that ignore repository includes. */
export function filterApprovalParticipantAssociationRows(ctx) {
  const model = responseModel(ctx);
  filterParticipantRows(ctx.body, currentUserId(ctx), model);
}
