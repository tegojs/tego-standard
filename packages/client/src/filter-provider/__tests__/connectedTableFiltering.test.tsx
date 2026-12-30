import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { useTableBlockProps } from '../../modules/blocks/data-blocks/table/hooks/useTableBlockProps';

const state = vi.hoisted(() => ({ field: {} as any, schema: {} as any, context: {} as any, blocks: [] as any[] }));

vi.mock('@tachybase/schema', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tachybase/schema')>()),
  useField: () => state.field,
  useFieldSchema: () => state.schema,
}));
vi.mock('../../block-provider/TableBlockProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../block-provider/TableBlockProvider')>()),
  useTableBlockContext: () => state.context,
}));
vi.mock('../FilterProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../FilterProvider')>()),
  useFilterBlock: () => ({ getDataBlocks: () => state.blocks }),
}));

function createTarget(uid, collectionName, defaultFilter, associatedFields = []) {
  const requests = [];
  const block = {
    uid,
    collection: { name: collectionName, dataSource: 'main' },
    defaultFilter,
    associatedFields,
    service: { params: [{ filter: defaultFilter }, { filters: {} }] },
    doFilter(params, filters) {
      requests.push(params.filter);
      block.service.params = [params, filters];
    },
  };
  return { block, requests };
}

function conditions(filter) {
  return Object.entries(filter).flatMap(([key, value]) =>
    key === '$and' ? (value as object[]).flatMap(conditions) : [{ [key]: value }],
  );
}

describe('connected table requests', () => {
  beforeEach(() => {
    state.field = { value: [], data: {}, componentProps: {} };
    state.schema = { 'x-uid': 'source', 'x-filter-targets': [] };
    state.context = { field: {}, rowKey: 'id' };
    state.blocks = [];
  });

  it('selects and deselects settlement #28 by add_id without inheriting add.name', () => {
    const ownScope = { category: { $eq: 'manual' } };
    const { block, requests } = createTarget('target', 'settlement_add_items', ownScope);
    state.schema['x-filter-targets'] = [{ uid: 'target', field: 'add_id' }];
    state.blocks = [
      {
        uid: 'source',
        collection: { name: 'settlements', dataSource: 'main' },
        defaultFilter: { add: { name: { $notEmpty: true } } },
        filterTargetUids: ['target'],
        filterTargets: state.schema['x-filter-targets'],
      },
      block,
    ];
    const { result } = renderHook(() => useTableBlockProps());
    let selection = [];
    const setSelection = (update) => (selection = update(selection));

    act(() => result.current.onClickRow({ id: 28 }, setSelection, selection));

    expect(selection).toEqual([28]);
    expect(conditions(requests[0])).toEqual(expect.arrayContaining([{ add_id: { $in: [28] } }, ownScope]));
    expect(conditions(requests[0]).every((condition) => !('add' in condition))).toBe(true);

    act(() => result.current.onClickRow({ id: 28 }, setSelection, selection));

    expect(selection).toEqual([]);
    expect(block.service.params[1]).toEqual({ filters: {} });
    expect(conditions(requests[1]).every((condition) => !('add' in condition) && !('add_id' in condition))).toBe(true);
    expect(conditions(requests[1])).toContainEqual(ownScope);
  });

  it('maps message user scope independently for each target and preserves its own filters', () => {
    const targets = [
      createTarget('first', 'record_message', { type: { $eq: 'unsigned' } }, [
        { name: 'system_message', target: 'system_message', targetKey: 'id' },
      ]),
      createTarget('second', 'message_archive', { archived: { $eq: false } }, [
        { name: 'message', target: 'system_message', targetKey: 'id' },
      ]),
    ];
    state.schema['x-filter-targets'] = [
      { uid: 'first', field: 'system_message.id' },
      { uid: 'second', field: 'message.id' },
    ];
    state.blocks = [
      {
        uid: 'source',
        collection: { name: 'system_message', dataSource: 'main' },
        defaultFilter: { user: { id: { $eq: 7 } } },
        filterTargetUids: ['first', 'second'],
        filterTargets: state.schema['x-filter-targets'],
      },
      ...targets.map(({ block }) => block),
    ];
    const { result } = renderHook(() => useTableBlockProps());

    act(() => result.current.onClickRow({ id: 28 }, () => {}, []));

    for (const [index, path] of ['system_message', 'message'].entries()) {
      const ownScope = targets[index].block.defaultFilter;
      expect(conditions(targets[index].requests[0])).toEqual(
        expect.arrayContaining([{ [path]: { id: { $in: [28] } } }, { [path]: { user: { id: { $eq: 7 } } } }, ownScope]),
      );
      expect(
        conditions(targets[index].requests[0]).every((condition) =>
          [path, ...Object.keys(ownScope)].includes(Object.keys(condition)[0]),
        ),
      ).toBe(true);
    }
  });
});
