import { useMemo } from 'react';
import { useFieldSchema } from '@tachybase/schema';

import { useAPIClient, useRequest } from '../../../api-client';
import { useCollection_deprecated, useCollectionManager_deprecated } from '../../../collection-manager';
import { getValues } from './shared';

export function useIsAssociation() {
  const schema = useFieldSchema();
  const { getField } = useCollection_deprecated();
  const { getCollectionJoinField } = useCollectionManager_deprecated();
  const name = schema['x-collection-field'] || schema.name;
  const field = getField(name) || getCollectionJoinField(name);
  return (
    !!field?.target ||
    (!field && !!schema['x-collection-field']) ||
    ['AssociationSelect', 'AssociationField'].includes(schema['x-component'])
  );
}

/** Stamp responses with the exact resource, tenant, role, user and source that authorized them. */
export function useRemoteSelectScope(service: any, headers: any) {
  const api = useAPIClient();
  const getHeaders = () => {
    const result: Record<string, any> = {};
    for (const source of [api.getHeaders(), headers, service?.headers]) {
      for (const [key, value] of Object.entries(source || {})) result[key.toLowerCase()] = value;
    }
    return Object.fromEntries(Object.entries(result).sort(([a], [b]) => a.localeCompare(b)));
  };
  const requestHeaders = getHeaders();
  const key = JSON.stringify({ service, headers: requestHeaders });
  return {
    api,
    key,
    headers: requestHeaders,
    isCurrent: () => key === JSON.stringify({ service, headers: getHeaders() }),
  };
}

/** Selected records are read by identity, independently of candidate search and pagination. */
export function useAssociationOptions(
  service: any,
  fieldNames: any,
  value: any,
  scope: ReturnType<typeof useRemoteSelectScope>,
  enabled: boolean,
) {
  const idsKey = JSON.stringify(
    getValues(value, fieldNames).filter((id) => typeof id === 'string' || typeof id === 'number'),
  );
  const ids = useMemo(() => JSON.parse(idsKey) as Array<string | number>, [idsKey]);
  const lookupKey = JSON.stringify({ idsKey, fieldNames });
  const { data, loading, error, refresh } = useRequest<{
    scope: string;
    api: typeof scope.api;
    lookupKey: string;
    rows: unknown;
  }>(
    async () => {
      if (!scope.isCurrent()) return;
      // Keep the target action, source, fields and appends. Candidate filters are not read permissions.
      // 保留目标 action、数据源、字段及展开项；候选搜索条件不代表读取权限。
      const {
        filter: _filter,
        page: _page,
        pageSize: _pageSize,
        limit: _limit,
        offset: _offset,
        sort: _sort,
        ...params
      } = service.params || {};
      const response = await scope.api.request({
        action: 'list',
        ...service,
        headers: scope.headers,
        params: { ...params, paginate: false, filter: { [fieldNames.value]: { $in: ids } } },
      });
      return { scope: scope.key, api: scope.api, lookupKey, rows: response?.data?.data };
    },
    { ready: enabled && ids.length > 0, refreshDeps: [scope.key, lookupKey, scope.api] },
  );
  const rows =
    enabled &&
    !error &&
    scope.isCurrent() &&
    data?.api === scope.api &&
    data?.scope === scope.key &&
    data?.lookupKey === lookupKey &&
    Array.isArray(data.rows)
      ? data.rows.filter((row) => ids.includes(row[fieldNames.value]))
      : [];
  // Preserve selection order and never use client objects as a label cache.
  return {
    options: ids.map((id) => rows.find((row) => row[fieldNames.value] === id)).filter(Boolean),
    loading,
    refresh: () => {
      if (enabled && ids.length) refresh();
    },
  };
}
