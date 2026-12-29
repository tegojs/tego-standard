import { TENANT_ENABLED_MODES } from '../constants';
import { translateTenantError } from '../locale';

function rejectViewConfiguration(ctx: any, error: 'viewTenantModeRequired' | 'viewTenantIdRequired'): never {
  const message = translateTenantError(ctx, error);
  if (typeof ctx?.throw === 'function') {
    ctx.throw(403, message);
  }

  throw Object.assign(new Error(message), { status: 403 });
}

/** Legacy views without a tenant mode keep their existing access rules. */
export function assertTenantViewConfiguration(ctx: any, collection: any) {
  if (!collection?.isView?.()) return;

  const tenancy = collection.options?.tenancy;
  if (tenancy == null || tenancy === '' || tenancy === 'shared') return;
  if (!TENANT_ENABLED_MODES.includes(tenancy)) {
    rejectViewConfiguration(ctx, 'viewTenantModeRequired');
  }

  const field = collection.getField?.('tenantId');
  const fieldType = typeof field?.get === 'function' ? field.get('type') : field?.options?.type;
  const attribute = collection.model?.rawAttributes?.tenantId;
  if (!attribute || !field || fieldType === 'context' || (attribute.type as { key?: string })?.key === 'VIRTUAL') {
    rejectViewConfiguration(ctx, 'viewTenantIdRequired');
  }
}
