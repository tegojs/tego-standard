import { Model } from '@tego/server';

import { describe, expect, it, vi } from 'vitest';

import { APPROVAL_ACTION_STATUS } from '../constants/status';
import ApprovalInstruction from '../instructions/Approval';

describe('ApprovalInstruction', () => {
  it('refreshes snapshots from plain model data when default serialization is broken', async () => {
    const persistedData = { id: 42, owner: { password: 'secret' }, title: 'visible' };
    class BrokenAssociationRecord extends Model {
      static associations = {};

      get(options?: { plain?: boolean }) {
        if (options?.plain) {
          return persistedData;
        }
        throw new TypeError("Cannot read properties of undefined (reading 'length')");
      }
    }
    const data = Object.create(BrokenAssociationRecord.prototype);
    data.dataValues = persistedData;
    const update = vi.fn();
    const approval = {
      collectionName: 'orders',
      get: vi.fn((key: string) => ({ workflowId: 1, dataKey: 42 })[key]),
      getWorkflow: vi.fn().mockResolvedValue({ config: { appends: [], summary: [] } }),
    };
    const recordRepository = {
      find: vi.fn().mockResolvedValue([{ status: APPROVAL_ACTION_STATUS.PENDING, approval }]),
      update,
    };
    const collection = {
      repository: { findOne: vi.fn().mockResolvedValue(data) },
      getField: vi.fn(() => undefined),
      model: { associations: {} },
    };
    const app = {
      dataSourceManager: {
        dataSources: {
          get: vi.fn(() => ({ collectionManager: { getCollection: vi.fn(() => collection) } })),
        },
      },
      db: {
        getRepository: vi.fn((name: string) => {
          if (name === 'approvalRecords') return recordRepository;
          if (name === 'users') return { find: vi.fn() };
          throw new Error(`Unexpected repository ${name}`);
        }),
      },
    };
    const workflow = { app, useDataSourceTransaction: vi.fn(() => undefined) };
    const instruction = new ApprovalInstruction(workflow as any);
    const node = {
      id: 1,
      config: { assignees: [7], branchMode: false, negotiation: 0, order: false },
    };
    const job = {
      nodeId: 1,
      latestUserJob: { userId: 7 },
      set: vi.fn(),
    };
    const processor = {
      getParsedValue: vi.fn((value) => value),
      getRepositoryContext: vi.fn(() => ({ state: {} })),
      logger: { debug: vi.fn() },
      options: { plugin: { app } },
      transaction: undefined,
    };

    await instruction.resume(node as any, job as any, processor as any);

    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        values: { snapshot: { id: 42, owner: {}, title: 'visible' } },
      }),
    );
  });

  it('refreshes a tenant-owned snapshot through the execution tenant scope', async () => {
    const persistedData = { id: 42, tenantId: 'tenant-a', title: 'visible' };
    const data = Object.assign(Object.create(Model.prototype), { dataValues: persistedData });
    const findOne = vi.fn().mockResolvedValue(data);
    const update = vi.fn();
    const approval = {
      collectionName: 'orders',
      get: vi.fn((key: string) => ({ workflowId: 1, dataKey: 42 })[key]),
      getWorkflow: vi.fn().mockResolvedValue({ config: { appends: [], summary: [] } }),
    };
    const recordRepository = {
      find: vi.fn().mockResolvedValue([{ status: APPROVAL_ACTION_STATUS.PENDING, approval }]),
      update,
    };
    const collection = {
      options: { tenancy: 'tenantInherited' },
      repository: { findOne },
      getField: vi.fn(() => undefined),
      model: { associations: {} },
    };
    const app = {
      dataSourceManager: {
        dataSources: {
          get: vi.fn(() => ({ collectionManager: { getCollection: vi.fn(() => collection) } })),
        },
      },
      db: {
        getRepository: vi.fn((name: string) => {
          if (name === 'approvalRecords') return recordRepository;
          if (name === 'users') return { find: vi.fn() };
          throw new Error(`Unexpected repository ${name}`);
        }),
      },
    };
    const workflow = { app, useDataSourceTransaction: vi.fn(() => undefined) };
    const instruction = new ApprovalInstruction(workflow as any);
    const node = {
      id: 1,
      config: { assignees: [7], branchMode: false, negotiation: 0, order: false },
    };
    const job = {
      nodeId: 1,
      latestUserJob: { userId: 7 },
      set: vi.fn(),
    };
    const context = {
      state: {
        currentTenant: { id: 'tenant-a' },
        currentTenantId: 'tenant-a',
        currentTenantDescendantIds: ['tenant-child'],
      },
    };
    const processor = {
      getParsedValue: vi.fn((value) => value),
      getRepositoryContext: vi.fn(() => context),
      logger: { debug: vi.fn() },
      options: { plugin: { app } },
      transaction: undefined,
    };

    await instruction.resume(node as any, job as any, processor as any);

    expect(findOne).toHaveBeenCalledWith(
      expect.objectContaining({
        filter: { tenantId: { $in: ['tenant-a', 'tenant-child'] } },
        context,
        filterByTk: 42,
      }),
    );
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        values: { snapshot: persistedData },
      }),
    );
  });

  it('preserves the existing snapshot when the scoped source record is unavailable', async () => {
    const findOne = vi.fn().mockResolvedValue(null);
    const update = vi.fn();
    const approval = {
      collectionName: 'orders',
      get: vi.fn((key: string) => ({ workflowId: 1, dataKey: 42 })[key]),
      getWorkflow: vi.fn().mockResolvedValue({ config: { appends: [], summary: [] } }),
    };
    const recordRepository = {
      find: vi.fn().mockResolvedValue([{ status: APPROVAL_ACTION_STATUS.PENDING, approval }]),
      update,
    };
    const collection = {
      options: { tenancy: 'tenantScoped' },
      repository: { findOne },
      getField: vi.fn(() => undefined),
      model: { associations: {} },
    };
    const app = {
      dataSourceManager: {
        dataSources: {
          get: vi.fn(() => ({ collectionManager: { getCollection: vi.fn(() => collection) } })),
        },
      },
      db: {
        getRepository: vi.fn((name: string) => {
          if (name === 'approvalRecords') return recordRepository;
          if (name === 'users') return { find: vi.fn() };
          throw new Error(`Unexpected repository ${name}`);
        }),
      },
    };
    const workflow = { app, useDataSourceTransaction: vi.fn(() => undefined) };
    const instruction = new ApprovalInstruction(workflow as any);
    const node = {
      id: 1,
      config: { assignees: [7], branchMode: false, negotiation: 0, order: false },
    };
    const job = {
      nodeId: 1,
      latestUserJob: { userId: 7 },
      set: vi.fn(),
    };
    const context = { state: { currentTenant: { id: 'tenant-a' }, currentTenantId: 'tenant-a' } };
    const processor = {
      getParsedValue: vi.fn((value) => value),
      getRepositoryContext: vi.fn(() => context),
      logger: { debug: vi.fn() },
      options: { plugin: { app } },
      transaction: undefined,
    };

    await instruction.resume(node as any, job as any, processor as any);

    expect(findOne).toHaveBeenCalledWith(
      expect.objectContaining({
        filter: { tenantId: 'tenant-a' },
        filterByTk: 42,
        context,
      }),
    );
    expect(update).not.toHaveBeenCalled();
  });
});
