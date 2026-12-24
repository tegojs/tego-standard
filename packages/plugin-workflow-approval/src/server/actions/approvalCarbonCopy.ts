import { COLLECTION_WORKFLOWS_NAME } from '@tachybase/module-workflow';
import { actions, Op } from '@tego/server';

import { APPROVAL_STATUS } from '../constants/status';
import {
  applyApprovalParticipantAssociationFilters,
  approvalChildParticipantFilter,
  filterApprovalParticipantAssociationRows,
} from '../helpers/participant-filter';
import { withCurrentTenantFilter } from '../helpers/tenant-filter';
import { findUniqueObjects } from '../utils';

/**
 * Handles the approval carbon copy resource action.
 */
export const approvalCarbonCopy = {
  async get(ctx, next) {
    applyApprovalParticipantAssociationFilters(ctx);
    ctx.action.mergeParams({ filter: withCurrentTenantFilter(ctx, approvalChildParticipantFilter(ctx)) });
    const result = await actions.get(ctx, next);
    filterApprovalParticipantAssociationRows(ctx);
    return result;
  },
  async list(ctx, next) {
    applyApprovalParticipantAssociationFilters(ctx);
    ctx.action.mergeParams({ filter: withCurrentTenantFilter(ctx, approvalChildParticipantFilter(ctx)) });
    const result = await actions.list(ctx, next);
    filterApprovalParticipantAssociationRows(ctx);
    return result;
  },
  async listCentralized(ctx, next) {
    applyApprovalParticipantAssociationFilters(ctx);
    const centralizedApprovalFlow = await ctx.db.getRepository(COLLECTION_WORKFLOWS_NAME).find({
      filter: {
        type: 'approval',
        'config.centralized': true,
      },
      fields: ['id'],
    });
    ctx.action.mergeParams({
      filter: approvalChildParticipantFilter(ctx),
    });
    ctx.action.mergeParams({
      filter: withCurrentTenantFilter(ctx, {
        workflowId: centralizedApprovalFlow.map((item) => item.id),
        approval: {
          status: {
            [Op.ne]: APPROVAL_STATUS.DRAFT,
          },
        },
      }),
    });

    await actions.list(ctx, next);
    filterApprovalParticipantAssociationRows(ctx);

    // NOTE: 进一步筛选, 筛选出同个用户下相同的approvalid, 只保留最新的一份.
    if (ctx.body.rows) {
      ctx.body.rows = findUniqueObjects(
        ctx.body.rows,
        ['userId', 'approvalId'],
        'createdAt',
        (a: string, b: string) => new Date(a).getTime() - new Date(b).getTime(),
      );
    }
  },
};
