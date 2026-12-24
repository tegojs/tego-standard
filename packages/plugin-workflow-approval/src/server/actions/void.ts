import { APPROVAL_ACTION_STATUS, APPROVAL_STATUS } from '../constants/status';
import { withCurrentTenantFilter } from '../helpers/tenant-filter';

/** Void an approved application while preserving its original approval records. */
export async function voidApproval(ctx, next) {
  const { filterByTk } = ctx.action.params;
  ctx.assert(filterByTk, 400, 'Approval ID is required');

  ctx.body = await ctx.db.sequelize.transaction(async (transaction) => {
    // Lock the parent before checking its state so concurrent requests cannot copy twice.
    await ctx.db.getModel('approvals').findByPk(filterByTk, {
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    const approval = await ctx.db.getRepository('approvals').findOne({
      filterByTk,
      filter: withCurrentTenantFilter(ctx),
      transaction,
    });
    ctx.assert(approval, 404, 'Approval not found');
    ctx.assert(
      ctx.state.currentUser?.id != null && String(approval.get('createdById')) === String(ctx.state.currentUser.id),
      403,
      'Only the applicant can void an application',
    );
    ctx.assert(approval.status === APPROVAL_STATUS.APPROVED, 409, 'Only approved applications can be voided');

    const recordsRepository = ctx.db.getRepository('approvalRecords');
    // The scoped parent owns these records; do not apply approvals-specific tenant
    // configuration to a different collection or omit historical child records.
    const records = await recordsRepository.find({
      filter: { approvalId: approval.id },
      transaction,
    });

    for (const record of records) {
      const values = { ...record.get({ plain: true }) };
      delete values.id;
      delete values.updatedAt;

      await recordsRepository.create({
        values: { ...values, status: APPROVAL_ACTION_STATUS.VOIDED },
        // The createdById context field reads this value in its create hook.
        context: { state: { ...ctx.state, currentUser: { id: values.createdById } } },
        transaction,
      });
      await record.update({ workflowId: null }, { transaction, silent: true });
    }

    await approval.update({ status: APPROVAL_STATUS.VOIDED }, { transaction });
    return approval.get({ plain: true });
  });
  await next();
}
