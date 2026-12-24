import { actions } from '@tego/server';

import {
  applyApprovalParticipantAssociationFilters,
  approvalExecutionParticipantFilter,
  filterApprovalParticipantAssociationRows,
} from '../helpers/participant-filter';
import { withCurrentTenantFilter } from '../helpers/tenant-filter';

export const approvalExecutions = {
  async get(ctx, next) {
    applyApprovalParticipantAssociationFilters(ctx);
    ctx.action.mergeParams({
      filter: withCurrentTenantFilter(ctx, {
        ...approvalExecutionParticipantFilter(ctx),
      }),
    });
    const result = await actions.get(ctx, next);
    filterApprovalParticipantAssociationRows(ctx);
    return result;
  },
};
