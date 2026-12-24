import { assertTenantViewConfiguration } from '../helpers/tenant-view';

function context() {
  return {
    throw(status: number, message: string): never {
      throw Object.assign(new Error(message), { status });
    },
    t: (message: string) => message,
  };
}

function view(options: Record<string, unknown>, fields: Record<string, unknown> = {}) {
  return {
    options,
    isView: () => true,
    getField: (name: string) => fields[name],
    model: {
      rawAttributes: Object.fromEntries(Object.keys(fields).map((name) => [name, { type: { key: 'STRING' } }])),
    },
  };
}

describe('tenant database view contract', () => {
  it('requires an explicit visibility setting', () => {
    expect(() => assertTenantViewConfiguration(context(), view({}))).toThrow(/no tenant visibility setting/i);
  });

  it('allows only an explicitly shared view without a tenantId output', () => {
    expect(() => assertTenantViewConfiguration(context(), view({ tenancy: 'shared' }))).not.toThrow();
  });

  it('requires a physical tenantId output for tenant-scoped views', () => {
    expect(() => assertTenantViewConfiguration(context(), view({ tenancy: 'tenantScoped' }))).toThrow(/real tenantId/i);
    expect(() =>
      assertTenantViewConfiguration(
        context(),
        view({ tenancy: 'tenantScoped' }, { tenantId: { options: { type: 'context' } } }),
      ),
    ).toThrow(/real tenantId/i);
  });

  it('accepts a tenant-scoped view with a physical tenantId output', () => {
    expect(() =>
      assertTenantViewConfiguration(
        context(),
        view({ tenancy: 'tenantInherited' }, { tenantId: { options: { type: 'string' } } }),
      ),
    ).not.toThrow();
  });

  it('does not affect ordinary collections', () => {
    expect(() => assertTenantViewConfiguration(context(), { options: {} })).not.toThrow();
  });
});
