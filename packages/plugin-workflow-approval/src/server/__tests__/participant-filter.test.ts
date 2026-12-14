import { Op } from 'sequelize';

import {
  applyApprovalParticipantAssociationFilters,
  approvalChildParticipantFilter,
} from '../helpers/participant-filter';

describe('approval participant filters', () => {
  it('limits approval task rows to the current user', () => {
    expect(approvalChildParticipantFilter({ state: { currentUser: { id: 12 } } })).toEqual({ userId: 12 });
  });

  it('scopes expanded task and copy associations to the current user', () => {
    const ctx = {
      state: {
        currentUser: { id: 12 },
        repositoryQueryOptions: {
          include: [{ association: 'records', where: { status: 1 } }],
        },
      },
      action: {
        params: {
          appends: ['records.snapshot', 'carbonCopies.user'],
        },
      },
    };

    applyApprovalParticipantAssociationFilters(ctx);

    const includes = ctx.state.repositoryQueryOptions.include;
    expect(includes).toHaveLength(2);
    expect(includes[0]).toMatchObject({
      association: 'records',
      required: false,
      where: { [Op.and]: [{ status: 1 }, { userId: 12 }] },
    });
    expect(includes[1]).toMatchObject({
      association: 'carbonCopies',
      required: false,
      where: { userId: 12 },
    });
  });

  it('scopes nested task and copy associations without dropping tenant predicates', () => {
    const tenantRecordFilter = { tenantId: 'tenant-a', status: 1 };
    const tenantCopyFilter = { tenantId: 'tenant-a', status: 2 };
    const ctx = {
      state: {
        currentUser: { id: 12 },
        repositoryQueryOptions: {
          include: [
            {
              association: 'approval',
              include: [
                { association: 'records', where: tenantRecordFilter },
                { association: 'carbonCopies', where: tenantCopyFilter },
              ],
            },
            {
              association: 'approvalExecution',
              include: [{ association: 'records', where: tenantRecordFilter }],
            },
          ],
        },
      },
      action: {
        params: {
          appends: ['approval.records.snapshot', 'approval.carbonCopies.user', 'approvalExecution.records.snapshot'],
        },
      },
    };

    applyApprovalParticipantAssociationFilters(ctx);

    const [approval, approvalExecution] = ctx.state.repositoryQueryOptions.include;
    expect(approval.include[0]).toMatchObject({
      association: 'records',
      required: false,
      where: { [Op.and]: [tenantRecordFilter, { userId: 12 }] },
    });
    expect(approval.include[1]).toMatchObject({
      association: 'carbonCopies',
      required: false,
      where: { [Op.and]: [tenantCopyFilter, { userId: 12 }] },
    });
    expect(approvalExecution.include[0]).toMatchObject({
      association: 'records',
      required: false,
      where: { [Op.and]: [tenantRecordFilter, { userId: 12 }] },
    });
  });
});
