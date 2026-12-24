import { Op } from 'sequelize';

import {
  applyApprovalParticipantAssociationFilters,
  approvalChildParticipantFilter,
  filterApprovalParticipantAssociationRows,
} from '../helpers/participant-filter';

const recordModel: any = { name: 'approvalRecords', associations: {} };
const copyModel: any = { name: 'approvalCarbonCopy', associations: {} };
const approvalModel: any = {
  name: 'approvals',
  associations: { records: { target: recordModel }, carbonCopies: { target: copyModel } },
};
const executionModel = { associations: { records: { target: recordModel }, approval: { target: approvalModel } } };
recordModel.associations.approval = { target: approvalModel };
approvalModel.associations.approval = { target: approvalModel };
approvalModel.associations.approvalExecution = { target: executionModel };
const db = { getCollection: () => ({ model: approvalModel }) };

describe('approval participant filters', () => {
  it('nests a repeated association name by path index', () => {
    const ctx: any = {
      db,
      state: { currentUser: { id: 12 } },
      action: { params: { appends: ['records.approval.records'] } },
    };
    applyApprovalParticipantAssociationFilters(ctx);
    expect(ctx.state.repositoryQueryOptions.include[0].include[0]).toMatchObject({
      association: 'approval',
      include: [{ association: 'records', where: { userId: 12 } }],
    });
  });

  it('filters only registered participant associations and preserves business JSON', () => {
    const recordsModel = { name: 'approvalRecords', associations: {} };
    const model = { associations: { records: { target: recordsModel } } };
    const business = { records: [{ userId: 99 }], carbonCopies: [{ userId: 99 }] };
    const row = { records: [{ userId: 12 }, { userId: 99 }], data: business, snapshot: business, summary: business };
    const ctx = {
      state: { currentUser: { id: 12 } },
      action: { resourceName: 'approvals' },
      db: { getCollection: () => ({ model }) },
      body: [row],
    };
    filterApprovalParticipantAssociationRows(ctx);
    expect(row.records).toEqual([{ userId: 12 }]);
    for (const json of [row.data, row.snapshot, row.summary]) expect(json).toEqual(business);
    expect(business.records).toEqual([{ userId: 99 }]);
    expect(business.carbonCopies).toEqual([{ userId: 99 }]);
  });
  it('limits approval task rows to the current user', () => {
    expect(approvalChildParticipantFilter({ state: { currentUser: { id: 12 } } })).toEqual({ userId: 12 });
  });

  it('scopes expanded task and copy associations to the current user', () => {
    const ctx = {
      db,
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
      db,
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
