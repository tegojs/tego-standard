import { col, fn, Op, type Repository } from '@tego/server';

import { castArray, cloneDeep, isPlainObject } from 'lodash';

function associationName(include: any): string | undefined {
  const association = include?.association;
  if (typeof association === 'string') return association;
  return association?.as;
}

function mergeWhere(left: any, right: any) {
  if (left === undefined) return right;
  if (right === undefined) return left;
  return { [Op.and]: [left, right] };
}

function mergeIncludes(left: any[] = [], right: any[] = []): any[] {
  const merged = left.map((include) => ({ ...include }));

  for (const extra of right) {
    if (!isPlainObject(extra)) throw new TypeError('Trusted export includes must be query option objects');
    const name = associationName(extra);
    const index = name ? merged.findIndex((include) => associationName(include) === name) : -1;
    if (index < 0) {
      merged.push({
        ...extra,
        ...(extra.include ? { include: mergeIncludes([], castArray(extra.include)) } : {}),
      });
      continue;
    }

    const current = merged[index];
    const next = { ...current, ...extra };
    next.where = mergeWhere(current.where, extra.where);
    if (current.include || extra.include) {
      next.include = mergeIncludes(castArray(current.include || []), castArray(extra.include || []));
    }
    if (current.through || extra.through) {
      next.through = {
        ...current.through,
        ...extra.through,
        where: mergeWhere(current.through?.where, extra.through?.where),
      };
    }
    if (current.required === true || extra.required === true) next.required = true;
    else if (current.required === false || extra.required === false) next.required = false;
    merged[index] = next;
  }

  return merged;
}

function hasTrustedQueryOptions(options: Record<string, unknown>) {
  return (
    options.where !== undefined ||
    (options.include !== undefined &&
      (Array.isArray(options.include) ? options.include.length > 0 : options.include !== null))
  );
}

function buildFindOptions(repository: Repository, options: Record<string, any>) {
  const { context, ...query } = options;
  const queryOptions = repository.buildQueryOptions({ ...cloneDeep(query), context, where: undefined });
  queryOptions.where = mergeWhere(queryOptions.where, options.where);
  const include = mergeExportIncludes(queryOptions.include || []);
  const modelOptions = { ...queryOptions, include };
  for (const key of ['filter', 'fields', 'appends', 'except', 'sort', 'context', 'filterByTk', 'targetCollection']) {
    delete modelOptions[key];
  }
  return modelOptions;
}

async function relationSource(repository: Repository, transaction: unknown) {
  const relation = repository as any;
  if (!relation.sourceCollection) return undefined;
  return relation.getSourceModel(transaction);
}

/** Executes trusted includes through Sequelize so association reloads cannot discard their where clauses. */
export function findExportRows(repository: Repository, options: Record<string, any>) {
  if (!hasTrustedQueryOptions(options)) return repository.find(options);

  return (async () => {
    const modelOptions = buildFindOptions(repository, options);
    const transaction = await (repository as any).getTransaction(options);
    const source = await relationSource(repository, transaction);
    if (source === null) return [];
    const result = source
      ? await source[(repository as any).accessors().get]({ ...modelOptions, transaction })
      : await repository.collection.model.findAll({ ...modelOptions, transaction });
    const rows = Array.isArray(result) ? result : result ? [result] : [];
    await repository.collection.db.emitAsync('afterRepositoryFind', {
      findOptions: options,
      dataCollection: repository.collection,
      data: rows,
    });
    return rows;
  })();
}

/** Revalidates downloads a page at a time without retaining the complete authorized result set. */
export async function* iterateExportRows(repository: Repository, options: Record<string, any>) {
  const primaryKey = repository.collection.model?.primaryKeyAttribute;
  if (!primaryKey) throw new TypeError('Private export validation requires a primary key');
  const pageSize = 256;
  let offset = 0;
  while (true) {
    // Root order does not affect the digest. A unique stable order prevents overlapping pages.
    const page = await findExportRows(repository, { ...options, sort: [primaryKey], offset, limit: pageSize });
    yield* page;
    if (page.length < pageSize) return;
    offset += pageSize;
  }
}

/** Counts with the same parsed trusted constraints as the rows that will be exported. */
export async function countExportRows(repository: Repository, options: Record<string, any>) {
  if (!hasTrustedQueryOptions(options)) return repository.count(options);

  const modelOptions = buildFindOptions(repository, options);
  const transaction = await (repository as any).getTransaction(options);
  const source = await relationSource(repository, transaction);
  if (source === null) return 0;
  const model = repository.collection.model;
  if (source) {
    const primaryKey = model.primaryKeyAttribute;
    if (!primaryKey) throw new TypeError('Association exports require a primary key');
    const primaryKeyField = model.rawAttributes[primaryKey].field || primaryKey;
    const result = await source[(repository as any).accessors().get]({
      ...modelOptions,
      attributes: [[fn('COUNT', fn('DISTINCT', col(`${model.name}.${primaryKeyField}`))), 'count']],
      includeIgnoreAttributes: false,
      raw: true,
      plain: true,
      transaction,
    });
    return Number(result?.count || 0);
  }
  const count = await model.count({ ...modelOptions, distinct: Boolean(model.primaryKeyAttribute), transaction });
  if (typeof count !== 'number') throw new TypeError('Grouped export counts are not supported');
  return count;
}

function mergeExportIncludes(includes: unknown) {
  return mergeIncludes([], castArray(includes));
}
