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

function createTarget(uid, collectionName, defaultFilter = {}, associatedFields = []) {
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

describe('connected table requests', () => {
  beforeEach(() => {
    state.field = { value: [], data: {}, componentProps: {} };
    state.schema = { 'x-uid': 'source', 'x-filter-targets': [] };
    state.context = { field: {}, rowKey: 'id' };
    state.blocks = [];
  });

  it('keeps the foreign key selection and target scope when clicking and deselecting a settlement', () => {
    const { block, requests } = createTarget('target', 'settlement_add_items', { category: { $eq: 'manual' } });
    state.schema['x-filter-targets'] = [{ uid: 'target', field: 'add_id' }];
    state.blocks = [
      {
        uid: 'source',
        collection: { name: 'settlements', dataSource: 'main' },
        defaultFilter: { $and: [{ add: { name: { $notEmpty: true } } }] },
        filterTargets: state.schema['x-filter-targets'],
      },
      block,
    ];
    const { result } = renderHook(() => useTableBlockProps());
    let selection = [];
    const setSelection = (update) => (selection = update(selection));

    act(() => result.current.onClickRow({ id: '9007199254740993' }, setSelection, selection));

    expect(block.service.params[1]).toEqual({
      filters: { source: { $and: [{ add_id: { $in: ['9007199254740993'] } }] } },
    });
    expect(JSON.stringify(requests[0])).not.toContain('"add":');
    expect(JSON.stringify(requests[0])).toContain('"category":{"$eq":"manual"}');

    act(() => result.current.onClickRow({ id: '9007199254740993' }, setSelection, selection));

    expect(selection).toEqual([]);
    expect(block.service.params[1]).toEqual({ filters: {} });
    expect(JSON.stringify(requests[1])).not.toContain('9007199254740993');
    expect(JSON.stringify(requests[1])).not.toContain('"add":');
    expect(JSON.stringify(requests[1])).toContain('"category":{"$eq":"manual"}');
  });

  it('maps message scopes separately for each target and preserves other active target filters', () => {
    const first = createTarget('first', 'record_message', { type: { $eq: 'unsigned' } }, [
      { name: 'system_message', target: 'system_message', targetKey: 'id' },
    ]);
    const second = createTarget('second', 'message_archive', { archived: { $eq: false } }, [
      { name: 'message', target: 'system_message', targetKey: 'id' },
    ]);
    state.schema['x-filter-targets'] = [
      { uid: 'first', field: 'system_message.id' },
      { uid: 'second', field: 'message.id' },
    ];
    state.blocks = [
      {
        uid: 'source',
        collection: { name: 'system_message', dataSource: 'main' },
        defaultFilter: { $and: [{ user: { id: { $eq: 7 } } }] },
        filterTargets: state.schema['x-filter-targets'],
      },
      first.block,
      second.block,
    ];
    const { result } = renderHook(() => useTableBlockProps());

    act(() => result.current.onClickRow({ id: 28 }, () => {}, []));

    expect(first.block.service.params[1]).toEqual({
      filters: { source: { $and: [{ 'system_message.id': { $in: [28] } }] } },
    });
    expect(second.block.service.params[1]).toEqual({
      filters: { source: { $and: [{ 'message.id': { $in: [28] } }] } },
    });
    expect(JSON.stringify(first.requests[0])).toContain('"system_message":{"user":{"id":{"$eq":7}}}');
    expect(JSON.stringify(first.requests[0])).toContain('"type":{"$eq":"unsigned"}');
    expect(JSON.stringify(second.requests[0])).toContain('"message":{"user":{"id":{"$eq":7}}}');
    expect(JSON.stringify(second.requests[0])).toContain('"archived":{"$eq":false}');
    expect(JSON.stringify(second.requests[0])).not.toContain('system_message');
    expect(JSON.stringify(second.requests[0])).not.toContain('unsigned');
  });
});
