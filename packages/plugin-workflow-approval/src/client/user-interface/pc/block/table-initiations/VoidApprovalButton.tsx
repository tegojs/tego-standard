import { createContext, useContext, useRef, useState } from 'react';
import { useAPIClient, useDataBlockRequest } from '@tachybase/client';
import { useField } from '@tachybase/schema';

import { message } from 'antd';

import { APPROVAL_INITIATION_STATUS } from '../../../../common/constants/approval-initiation-status';
import { useTranslation } from '../../../../locale';

export const VoidActionContext = createContext<{
  approval: { id: number | string; status: number };
  onVoided: () => unknown;
} | null>(null);

// Only the My Initiations detail provides this context; other form uses hide the action.
export const ProviderVoidAction = ({ children }) => {
  const context = useContext(VoidActionContext);
  return context?.approval.status === APPROVAL_INITIATION_STATUS.APPROVED ? children : null;
};

export function useVoidAction() {
  const context = useContext(VoidActionContext);
  const api = useAPIClient();
  const tableRequest = useDataBlockRequest();
  const field = useField();
  const { t } = useTranslation();
  const submitting = useRef(false);
  const [voided, setVoided] = useState(false);

  return {
    disabled: voided,
    async run() {
      if (!context || submitting.current || voided) return;
      submitting.current = true;
      field.data = { ...field.data, loading: true };
      try {
        await api.resource('approvals').void({ filterByTk: context.approval.id });
      } catch {
        message.error(t('Failed to void application'));
        return;
      } finally {
        submitting.current = false;
        field.data.loading = false;
      }
      setVoided(true);
      field.visible = false;
      message.success(t('Application voided'));
      const results = await Promise.allSettled([
        Promise.resolve().then(() => context.onVoided()),
        Promise.resolve().then(() => tableRequest?.refresh()),
      ]);
      if (results.some((result) => result.status === 'rejected')) {
        message.warning(t('Application voided. Please refresh the page'));
      }
    },
  };
}
