/**
 * Tenant helper drift-prevention tests for plugin-block-charts.
 *
 * Compares the local chart query tenant-scope middleware output against the
 * authoritative applyTenantFilterToContext from @tachybase/module-tenant.
 * The runtime imports the shared database-view guard; chart filter parity is verified below.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { applyTenantFilterToContext } from '@tachybase/module-tenant';

import { describe, expect, it, vi } from 'vitest';

import { applyTenantScope, query } from '../actions/query';

const chartTenantAwareFiles = ['actions/query.ts'];

// ---------------------------------------------------------------------------
// Shared scenarios: tenantScoped / tenantInherited / legacy / write actions
// ---------------------------------------------------------------------------

const SCENARIOS = [
  {
    name: 'tenantScoped list appends tenantId filter',
    tenancy: 'tenantScoped' as const,
    state: { currentTenantId: 'tenant-a' },
    actionName: 'list',
    inputFilter: { status: 'published' },
    expectedFilter: { $and: [{ status: 'published' }, { tenantId: 'tenant-a' }] },
  },
  {
    name: 'tenantScoped list with legacy data includes null tenantId',
    tenancy: 'tenantScoped' as const,
    state: { currentTenantId: 'tenant-a' },
    actionName: 'list',
    inputFilter: { status: 'published' },
    legacyDataTenantIds: ['tenant-a'],
    expectedFilter: {
      $and: [{ status: 'published' }, { $or: [{ tenantId: 'tenant-a' }, { tenantId: null }] }],
    },
  },
  {
    name: 'tenantInherited list uses $in with descendants',
    tenancy: 'tenantInherited' as const,
    state: { currentTenantId: 'parent-a', currentTenantDescendantIds: ['child-1', 'child-2'] },
    actionName: 'list',
    inputFilter: { status: 'published' },
    expectedFilter: {
      $and: [{ status: 'published' }, { tenantId: { $in: ['parent-a', 'child-1', 'child-2'] } }],
    },
  },
  {
    name: 'tenantInherited list with legacy data',
    tenancy: 'tenantInherited' as const,
    state: { currentTenantId: 'parent-a', currentTenantDescendantIds: ['child-1'] },
    actionName: 'list',
    inputFilter: { status: 'published' },
    legacyDataTenantIds: ['parent-a'],
    expectedFilter: {
      $and: [{ status: 'published' }, { $or: [{ tenantId: { $in: ['parent-a', 'child-1'] } }, { tenantId: null }] }],
    },
  },
  {
    name: 'tenantScoped export strips user tenantId and enforces current tenant',
    tenancy: 'tenantScoped' as const,
    state: { currentTenantId: 'tenant-a' },
    actionName: 'export',
    inputFilter: { status: 'published', tenantId: 'tenant-b' },
    expectedFilter: { $and: [{ status: 'published' }, { tenantId: 'tenant-a' }] },
  },
  {
    name: 'tenantScoped list with empty filter produces tenant filter only',
    tenancy: 'tenantScoped' as const,
    state: { currentTenantId: 'tenant-a' },
    actionName: 'list',
    inputFilter: {},
    expectedFilter: { tenantId: 'tenant-a' },
  },
];

describe('charts > tenant helper drift', () => {
  it('imports only the shared tenant-view guard from module-tenant', () => {
    for (const file of chartTenantAwareFiles) {
      const source = readFileSync(resolve(__dirname, '..', file), 'utf8');
      expect(source).toContain("import { assertTenantViewConfiguration } from '@tachybase/module-tenant'");
      expect(source).not.toContain('applyTenantFilterToContext');
    }
  });

  describe.each(SCENARIOS)('$name', (scenario) => {
    it('local applyTenantScope matches authoritative behavior', async () => {
      const collectionName = 'drift_test_collection';
      const mockCollection = {
        options: {
          tenancy: scenario.tenancy,
          ...(scenario.legacyDataTenantIds ? { legacyDataTenantIds: scenario.legacyDataTenantIds } : {}),
        },
      };

      // Run local chart middleware
      const ctx: any = {
        state: { ...scenario.state },
        db: {
          getCollection: vi.fn().mockReturnValue(mockCollection),
        },
        action: {
          params: {
            values: {
              collection: collectionName,
              filter: { ...scenario.inputFilter },
            },
          },
        },
      };
      await applyTenantScope(ctx, async () => {});
      const localFilter = ctx.action.params.values.filter;

      // Run authoritative implementation with equivalent inputs
      const authOptions = applyTenantFilterToContext(
        { state: { ...scenario.state } },
        {
          options: {
            tenancy: scenario.tenancy,
            ...(scenario.legacyDataTenantIds ? { legacyDataTenantIds: scenario.legacyDataTenantIds } : {}),
          },
        },
        scenario.actionName,
        { filter: { ...scenario.inputFilter } },
      );
      const authFilter = (authOptions as any).filter;

      // Both should match expected
      expect(localFilter).toEqual(scenario.expectedFilter);
      expect(authFilter).toEqual(scenario.expectedFilter);

      // Critical: local and authoritative must produce identical results
      expect(localFilter).toEqual(authFilter);
    });
  });

  it('applyTenantScope is a no-op for non-tenant collections', async () => {
    const inputFilter = { status: 'published' };
    const ctx: any = {
      state: { currentTenantId: 'tenant-a' },
      db: {
        getCollection: vi.fn().mockReturnValue({ options: {} }),
      },
      action: {
        params: {
          values: {
            collection: 'shared_collection',
            filter: { ...inputFilter },
          },
        },
      },
    };
    await applyTenantScope(ctx, async () => {});
    expect(ctx.action.params.values.filter).toEqual(inputFilter);

    // Authoritative should also be a no-op
    const authOptions = applyTenantFilterToContext(
      { state: { currentTenantId: 'tenant-a' } },
      { options: { tenancy: 'shared' } },
      'list',
      { filter: { ...inputFilter } },
    );
    expect((authOptions as any).filter).toEqual(inputFilter);
  });

  it('fails closed when the tenant plugin is enabled but request context is missing', async () => {
    const next = vi.fn();
    const ctx: any = {
      state: {},
      tego: {
        pm: {
          get: vi.fn().mockReturnValue({ enabled: true }),
        },
      },
      db: {
        getCollection: vi.fn().mockReturnValue({ options: { tenancy: 'tenantScoped' } }),
      },
      action: {
        params: {
          values: {
            collection: 'tenant_records',
            filter: { status: 'published' },
          },
        },
      },
      throw(status: number, message: string) {
        const error: any = new Error(message);
        error.status = status;
        throw error;
      },
    };

    await expect(applyTenantScope(ctx, next)).rejects.toMatchObject({ status: 403 });
    expect(next).not.toHaveBeenCalled();
    expect(ctx.action.params.values.filter).toEqual({ status: 'published' });
  });

  it('checks tenant context before serving a cached tenant query', async () => {
    const cacheGet = vi.fn().mockResolvedValue({ data: 'cached cross-tenant result' });
    const ctx: any = {
      state: { currentRole: 'root' },
      tego: {
        pm: {
          get: vi.fn().mockReturnValue({ enabled: true }),
        },
        cacheManager: {
          getCache: vi.fn().mockReturnValue({ get: cacheGet, set: vi.fn() }),
        },
      },
      db: {
        getCollection: vi.fn().mockReturnValue({ options: { tenancy: 'tenantScoped' } }),
      },
      action: {
        params: {
          values: {
            collection: 'tenant_records',
            uid: 'chart-1',
            cache: { enabled: true },
            filter: { status: 'published' },
          },
        },
      },
      throw(status: number, errorOrMessage: any) {
        if (errorOrMessage instanceof Error) {
          throw errorOrMessage;
        }
        const error: any = new Error(errorOrMessage);
        error.status = status;
        throw error;
      },
    };

    await expect(query(ctx, vi.fn())).rejects.toMatchObject({ status: 403 });
    expect(cacheGet).not.toHaveBeenCalled();
  });
});
