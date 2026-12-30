import { isEqual } from 'lodash';

import { mergeFilter } from './utils';

/** 与 FilterProvider.DataBlock 对齐，用于合并「谁连接了我」带来的 defaultFilter */
export type DataBlockIncomingRef = {
  uid: string;
  defaultFilter?: any;
  sourceFilter?: any;
  /** 本块在 schema 的 x-filter-targets 里声明的连接目标 uid 列表（发起方） */
  filterTargetUids?: string[];
  filterTargets?: { uid: string; field?: string }[];
  collection?: { name: string; dataSource?: string; filterTargetKey?: string };
  associatedFields?: { name?: string; type?: string; target?: string; targetKey?: string; foreignKey?: string }[];
};

const scopeFilterByAssociation = (filter: Record<string, any>, association: string): Record<string, any> => {
  const result: Record<string, any> = {};
  for (const [key, value] of Object.entries(filter)) {
    if (key === '$and' || key === '$or') {
      result[key] = value.map((condition) => scopeFilterByAssociation(condition, association));
    } else if (key === '$not') {
      result[key] = scopeFilterByAssociation(value, association);
    } else {
      result[association] = { ...result[association], [key]: value };
    }
  }
  return result;
};

/**
 * 被连接的数据卡片：将连接发起方数据卡片上的 defaultFilter（如设置数据范围）与自身 filter 做 $and。
 */
export function mergeIncomingFiltersFromSourceBlocks(
  ownFilter: unknown,
  currentBlockUid: string,
  dataBlocks: DataBlockIncomingRef[],
  currentBlock?: DataBlockIncomingRef,
): any {
  if (!currentBlockUid) {
    return ownFilter ?? {};
  }
  const blocks = currentBlock ? [...dataBlocks.filter((b) => b.uid !== currentBlockUid), currentBlock] : dataBlocks;
  const sourceFilters = blocks
    .filter(
      (b) =>
        b.filterTargets?.some((target) => target.uid === currentBlockUid) ||
        b.filterTargetUids?.includes(currentBlockUid),
    )
    .map((b) => getFilterSourceDefaultFilter(blocks, b.uid, currentBlockUid))
    .filter((f) => f && typeof f === 'object' && Object.keys(f).length > 0);
  if (!sourceFilters.length) {
    return ownFilter ?? {};
  }
  const own = ownFilter && typeof ownFilter === 'object' ? ownFilter : {};
  return mergeFilter([...sourceFilters, own], '$and');
}

/**
 * 带 x-filter-targets 的连接发起方（表格、筛选表单等）自身的 defaultFilter。
 */
export function getFilterSourceDefaultFilter(
  dataBlocks: DataBlockIncomingRef[],
  filterSourceUid: string | undefined,
  targetBlockUid?: string,
): Record<string, any> {
  const source = dataBlocks.find((b) => b.uid === filterSourceUid);
  const filter = targetBlockUid === undefined ? source?.defaultFilter : (source?.sourceFilter ?? source?.defaultFilter);
  if (!filter || typeof filter !== 'object' || !Object.keys(filter).length) {
    return {};
  }
  if (targetBlockUid === undefined) {
    return filter;
  }
  const target = dataBlocks.find((b) => b.uid === targetBlockUid);
  if (!source?.collection || !target?.collection || source.collection.dataSource !== target.collection.dataSource) {
    return {};
  }
  const connection = source.filterTargets?.find((item) => item.uid === targetBlockUid);
  let scopedFilter = filter;
  if (connection?.field || source.collection.name !== target.collection.name) {
    const association = target.associatedFields?.find(
      (field) =>
        !!connection?.field &&
        field.target === source.collection.name &&
        (connection.field === `${field.name}.${field.targetKey || 'id'}` ||
          (field.type === 'belongsTo' && connection.field === field.foreignKey)),
    );
    if (association) {
      scopedFilter = scopeFilterByAssociation(filter, association.name);
    } else if (
      source.collection.name !== target.collection.name ||
      connection?.field !== (source.collection.filterTargetKey || 'id')
    ) {
      // A scalar selection path cannot carry arbitrary source conditions. / 普通外键只映射选中值。
      return {};
    }
  }
  return isEqual(scopedFilter, target.sourceFilter ?? target.defaultFilter) ? {} : scopedFilter;
}
