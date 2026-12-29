import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { useResetBlockActionProps } from '../../block-provider/hooks';
import { FilterBlockProvider, useFilterBlock } from '../FilterProvider';
import { useFilterAPI } from '../utils';

const state = vi.hoisted(() => ({ field: {} as any, schema: {} as any }));

vi.mock('@tachybase/schema', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tachybase/schema')>()),
  useField: () => state.field,
  useFieldSchema: () => state.schema,
  useForm: () => ({ reset() {} }),
}));

function createTarget(uid, collectionName, sourceFilter = {}) {
  const requests = [];
  const block = {
    uid,
    collection: { name: collectionName, dataSource: 'main' },
    sourceFilter,
    defaultFilter: sourceFilter,
    associatedFields: [],
    service: { params: [{ filter: sourceFilter }, { filters: {} }] },
    doFilter(params, filters) {
      requests.push(params.filter);
      block.service.params = [params, filters];
    },
  };
  return { block, requests };
}

describe('connected filter API and reset', () => {
  beforeEach(() => {
    state.field = { data: {} };
    state.schema = { 'x-uid': 'source', 'x-filter-targets': [] };
  });

  it('resolves function-valued fields and operators for every target', () => {
    const first = createTarget('first', 'record_message');
    const second = createTarget('second', 'settlement_add_items');
    state.schema['x-filter-targets'] = [
      { uid: 'first', field: 'system_message.id' },
      { uid: 'second', field: 'add_id' },
    ];
    const { result } = renderHook(() => ({ registry: useFilterBlock(), filter: useFilterAPI() }), {
      wrapper: FilterBlockProvider,
    });
    act(() => {
      result.current.registry.recordDataBlocks(first.block as any);
      result.current.registry.recordDataBlocks(second.block as any);
    });

    act(() =>
      result.current.filter.doFilter(
        28,
        (target) => target.field,
        (target) => (target.uid === 'first' ? '$eq' : '$ne'),
      ),
    );

    expect(first.requests).toEqual([{ $and: [{ system_message: { id: { $eq: 28 } } }] }]);
    expect(second.requests).toEqual([{ $and: [{ add_id: { $ne: 28 } }] }]);
  });

  it('preserves both incoming scopes, the target scope and other active filters when filtering and resetting', async () => {
    const firstScope = { user: { id: { $eq: 7 } } };
    const secondScope = { read: { $eq: false } };
    const ownScope = { type: { $eq: 'unsigned' } };
    const toolbarFilter = { createdAt: { $gt: '2026-01-01' } };
    const target = createTarget('target', 'messages', ownScope);
    target.block.service.params[1] = { filters: { toolbar: toolbarFilter } };
    const sources = [
      {
        uid: 'first-source',
        collection: { name: 'messages', dataSource: 'main' },
        sourceFilter: firstScope,
        defaultFilter: firstScope,
        filterTargets: [{ uid: 'target' }],
      },
      {
        uid: 'source',
        collection: { name: 'messages', dataSource: 'main' },
        sourceFilter: secondScope,
        defaultFilter: secondScope,
        filterTargets: [{ uid: 'target' }],
      },
    ];
    state.schema['x-filter-targets'] = [{ uid: 'target' }];
    const { result } = renderHook(
      () => ({ registry: useFilterBlock(), filter: useFilterAPI(), reset: useResetBlockActionProps() }),
      { wrapper: FilterBlockProvider },
    );
    act(() => {
      [...sources, target.block].forEach((block) => result.current.registry.recordDataBlocks(block as any));
    });

    act(() => result.current.filter.doFilter('reminder', 'title', '$includes'));

    expect(target.requests[0]).toEqual({
      $and: [
        toolbarFilter,
        { $and: [{ title: { $includes: 'reminder' } }] },
        { $and: [firstScope, secondScope, ownScope] },
      ],
    });

    await act(async () => result.current.reset.onClick());

    expect(target.block.service.params[1]).toEqual({ filters: { toolbar: toolbarFilter } });
    expect(target.requests[1]).toEqual({
      $and: [toolbarFilter, { $and: [firstScope, secondScope, ownScope] }],
    });
  });
});
