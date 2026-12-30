import { mockDatabase } from '@tego/server';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { voidApproval } from '../../actions/void';

// Real database transactions verify that both copied and original rows roll back together.
describe('void approved application', () => {
  let db;
  let ctx;
  beforeEach(async () => {
    db = mockDatabase({ dialect: 'sqlite', storage: ':memory:' });
    db.collection({
      name: 'approvals',
      fields: [
        { name: 'status', type: 'integer' },
        { name: 'tenantId', type: 'string' },
      ],
    });
    db.collection({
      name: 'approvalRecords',
      fields: [
        {
          name: 'createdById',
          type: 'context',
          dataType: 'bigInt',
          dataIndex: 'state.currentUser.id',
          createOnly: true,
        },
        { name: 'approvalId', type: 'bigInt' },
        { name: 'workflowId', type: 'bigInt' },
        { name: 'status', type: 'integer' },
        { name: 'comment', type: 'text' },
        { name: 'snapshot', type: 'json' },
        { name: 'tenantId', type: 'string' },
      ],
    });
    await db.sync();
    ctx = {
      db,
      state: { currentUser: { id: 77 } },
      action: { resourceName: 'approvals', params: { filterByTk: 1 } },
      assert(value, status, message) {
        if (!value) throw Object.assign(new Error(message), { status });
      },
    };
    await db.getRepository('approvals').create({
      values: [
        { id: 1, status: 4 },
        { id: 2, status: 4 },
      ],
    });
    await db.getRepository('approvalRecords').create({
      values: [
        { id: 10, approvalId: 1, workflowId: 8, status: 2, comment: 'approved', snapshot: { total: 50 } },
        { id: 11, approvalId: 1, workflowId: 9, status: 1 },
        { id: 12, approvalId: 2, workflowId: 8, status: 2 },
      ],
    });
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await db.close();
  });

  it('copies every matching record, retains workflow IDs and preserves originals', async () => {
    const createdAt = new Date('2024-01-01T00:00:00Z');
    const updatedAt = new Date('2024-02-01T00:00:00Z');
    await db.getModel('approvalRecords').update({ createdAt, updatedAt }, { where: { approvalId: 1 }, silent: true });
    await db.getModel('approvalRecords').update({ createdById: 42 }, { where: { id: 10 }, silent: true });
    await db.getModel('approvalRecords').update({ createdById: 43 }, { where: { id: 11 }, silent: true });
    const startedAt = Date.now();
    await voidApproval(ctx, vi.fn());
    expect((await db.getRepository('approvals').findOne({ filterByTk: 1 })).status).toBe(-3);
    const rows = await db.getRepository('approvalRecords').find({ filter: { approvalId: 1 }, sort: ['id'] });
    expect(rows).toHaveLength(4);
    expect(rows.slice(0, 2).map((r) => [r.id, r.status, r.workflowId])).toEqual([
      [10, 2, null],
      [11, 1, null],
    ]);
    expect(rows.slice(2).map((r) => [r.status, r.workflowId])).toEqual([
      [-4, 8],
      [-4, 9],
    ]);
    for (const original of rows.slice(0, 2)) {
      expect(original.updatedAt).toEqual(updatedAt);
    }
    for (const copy of rows.slice(2)) {
      expect(copy.createdAt).toEqual(createdAt);
      expect(copy.updatedAt.getTime()).toBeGreaterThanOrEqual(startedAt);
    }
    expect(rows.map((row) => row.createdById)).toEqual([42, 43, 42, 43]);
    expect(rows[2].comment).toBe('approved');
    expect(rows[2].snapshot).toEqual({ total: 50 });
    expect((await db.getRepository('approvalRecords').findOne({ filterByTk: 12 })).workflowId).toBe(8);
    await expect(voidApproval(ctx, vi.fn())).rejects.toMatchObject({ status: 409 });
    expect(await db.getRepository('approvalRecords').count()).toBe(5);
  });

  it.each([0, 1, 2, 3, 5, -1, -2, -3])('rejects status %s without copying records', async (status) => {
    await db.getRepository('approvals').update({ filterByTk: 1, values: { status } });
    await expect(voidApproval(ctx, vi.fn())).rejects.toMatchObject({ status: 409 });
    expect(await db.getRepository('approvalRecords').count()).toBe(3);
  });

  it('rolls back original and copied rows when a later copy fails', async () => {
    const model = db.getModel('approvalRecords');
    model.addHook('beforeCreate', 'fail-second-copy', (row) => {
      if (row.status === -4 && row.workflowId === 9) throw new Error('copy failed');
    });
    await expect(voidApproval(ctx, vi.fn())).rejects.toThrow('copy failed');
    expect(await db.getRepository('approvalRecords').count()).toBe(3);
    expect((await db.getRepository('approvalRecords').findOne({ filterByTk: 10 })).workflowId).toBe(8);
    expect((await db.getRepository('approvals').findOne({ filterByTk: 1 })).status).toBe(4);
  });

  it('rolls back every copied record when saving the voided application fails', async () => {
    const records = db.getRepository('approvalRecords');
    const before = (await records.find({ sort: ['id'] })).map((record) => record.toJSON());
    db.getModel('approvals').addHook('beforeUpdate', 'fail-void-status', (approval) => {
      if (approval.status === -3) throw new Error('void status failed');
    });

    await expect(voidApproval(ctx, vi.fn())).rejects.toThrow('void status failed');

    expect((await records.find({ sort: ['id'] })).map((record) => record.toJSON())).toEqual(before);
    expect((await db.getModel('approvals').findByPk(1)).status).toBe(4);
    expect((await db.getModel('approvals').findByPk(2)).status).toBe(4);
  });

  it('voids an approved application without records and leaves other records unchanged', async () => {
    await db.getRepository('approvals').create({ values: { id: 3, status: 4 } });
    const records = db.getRepository('approvalRecords');
    const before = (await records.find({ sort: ['id'] })).map((record) => record.toJSON());
    ctx.action.params.filterByTk = 3;

    await voidApproval(ctx, vi.fn());

    expect(ctx.body).toMatchObject({ id: 3, status: -3 });
    expect((await db.getModel('approvals').findByPk(3)).status).toBe(-3);
    expect((await records.find({ sort: ['id'] })).map((record) => record.toJSON())).toEqual(before);
  });

  it('does not void an application outside the current tenant', async () => {
    ctx.state.currentTenantId = 'tenant-a';
    db.getCollection('approvals').options.tenancy = 'tenantScoped';
    await expect(voidApproval(ctx, vi.fn())).rejects.toMatchObject({ status: 404 });
    expect(await db.getRepository('approvalRecords').count()).toBe(3);
  });

  it('rejects missing ID and missing applications', async () => {
    ctx.action.params.filterByTk = undefined;
    await expect(voidApproval(ctx, vi.fn())).rejects.toMatchObject({ status: 400 });
    ctx.action.params.filterByTk = 999;
    await expect(voidApproval(ctx, vi.fn())).rejects.toMatchObject({ status: 404 });
  });
});
