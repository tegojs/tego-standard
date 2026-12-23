import React from 'react';
import { cleanup, render, screen } from '@tachybase/test/client';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { APPROVAL_INITIATION_STATUS as STATUS } from '../../constants/approval-initiation-status';
import { ProviderActionReminder } from '../ActionReminder.provider';

const state = vi.hoisted(() => ({ status: 2, createdById: 7, latestExecutionId: 10 }));
vi.mock('../ApprovalData.provider', () => ({ useApproval: () => state }));

vi.mock('@tachybase/client', () => ({ useCurrentUserContext: () => ({ data: { data: { id: 7 } } }) }));
vi.mock('../approvalExecution', () => ({ useContextApprovalExecution: () => ({ id: 10 }) }));

beforeEach(() => {
  Object.assign(state, { status: STATUS.SUBMITTED, createdById: 7, latestExecutionId: 10 });
});
afterEach(cleanup);

describe('reminder visibility', () => {
  it.each([STATUS.VOIDED, STATUS.DRAFT, STATUS.RETURNED, STATUS.APPROVED])('hides for status %s', (status) => {
    state.status = status;
    render(<ProviderActionReminder>Reminder</ProviderActionReminder>);
    expect(screen.queryByText('Reminder')).toBeNull();
  });
  it.each([STATUS.SUBMITTED, STATUS.PROCESSING])(
    'shows for status %s for the initiator on the latest execution',
    (status) => {
      state.status = status;
      render(<ProviderActionReminder>Reminder</ProviderActionReminder>);
      expect(screen.queryByText('Reminder')).not.toBeNull();
    },
  );
  it('hides for another initiator or historical execution', () => {
    state.createdById = 8;
    const view = render(<ProviderActionReminder>Reminder</ProviderActionReminder>);
    expect(screen.queryByText('Reminder')).toBeNull();
    state.createdById = 7;
    state.latestExecutionId = 11;
    view.rerender(<ProviderActionReminder>Reminder</ProviderActionReminder>);
    expect(screen.queryByText('Reminder')).toBeNull();
  });
});
