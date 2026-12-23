import React from 'react';
import { act, cleanup, render, renderHook, screen } from '@tachybase/test/client';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ProviderVoidAction, useVoidAction, VoidActionContext } from '../VoidApprovalButton';

const mocks = vi.hoisted(() => ({
  submit: vi.fn(),
  refresh: vi.fn(),
  detailRefresh: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
  warning: vi.fn(),
  field: { data: {}, visible: true },
}));
vi.mock('@tachybase/client', () => ({
  useAPIClient: () => ({ resource: () => ({ void: mocks.submit }) }),
  useDataBlockRequest: () => ({ refresh: mocks.refresh }),
}));
vi.mock('@tachybase/schema', () => ({ useField: () => mocks.field }));
vi.mock('../../../../../locale', () => ({ useTranslation: () => ({ t: (key) => key }) }));
vi.mock('antd', () => ({ message: { success: mocks.success, error: mocks.error, warning: mocks.warning } }));

const wrapper = ({ children }) => (
  <VoidActionContext.Provider value={{ approval: { id: 17, status: 4 }, onVoided: mocks.detailRefresh }}>
    {children}
  </VoidActionContext.Provider>
);
afterEach(cleanup);
beforeEach(() => {
  vi.resetAllMocks();
  mocks.field.data = {};
  mocks.field.visible = true;
  mocks.submit.mockResolvedValue({});
});

describe('configurable void action', () => {
  it.each([0, 1, 2, 3, 5, -1, -2, -3])('hides for status %s', (status) => {
    render(
      <VoidActionContext.Provider value={{ approval: { id: 17, status }, onVoided: mocks.detailRefresh }}>
        <ProviderVoidAction>Void</ProviderVoidAction>
      </VoidActionContext.Provider>,
    );
    expect(screen.queryByText('Void')).toBeNull();
  });
  it('shows for approved applications and hides outside My Initiations', () => {
    const view = render(<ProviderVoidAction>Void</ProviderVoidAction>, { wrapper });
    expect(screen.queryByText('Void')).not.toBeNull();
    view.unmount();
    render(<ProviderVoidAction>Void</ProviderVoidAction>);
    expect(screen.queryByText('Void')).toBeNull();
  });
  it('submits the approval ID, refreshes and hides the schema field', async () => {
    const { result } = renderHook(useVoidAction, { wrapper });
    await act(async () => {
      await result.current.run();
    });
    expect(mocks.submit).toHaveBeenCalledWith({ filterByTk: 17 });
    expect(mocks.refresh).toHaveBeenCalledOnce();
    expect(mocks.detailRefresh).toHaveBeenCalledOnce();
    expect(mocks.field.visible).toBe(false);
  });
  it('keeps the field visible on failure and resets loading', async () => {
    mocks.submit.mockRejectedValue(new Error('failed'));
    const { result } = renderHook(useVoidAction, { wrapper });
    await act(async () => {
      await result.current.run();
    });
    expect(mocks.error).toHaveBeenCalledOnce();
    expect(mocks.field.visible).toBe(true);
    expect(mocks.field.data).toEqual({ loading: false });
    expect(mocks.refresh).not.toHaveBeenCalled();
  });
  it('prevents concurrent submissions', async () => {
    let finish;
    mocks.submit.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const { result } = renderHook(useVoidAction, { wrapper });
    await act(async () => {
      const first = result.current.run();
      await result.current.run();
      expect(mocks.submit).toHaveBeenCalledOnce();
      finish({});
      await first;
    });
  });
  it('distinguishes refresh failure from void failure', async () => {
    mocks.detailRefresh.mockRejectedValue(new Error('refresh failed'));
    const { result } = renderHook(useVoidAction, { wrapper });
    await act(async () => {
      await result.current.run();
    });
    expect(mocks.warning).toHaveBeenCalledOnce();
    expect(mocks.success).toHaveBeenCalledOnce();
    expect(mocks.error).not.toHaveBeenCalled();
  });
});
