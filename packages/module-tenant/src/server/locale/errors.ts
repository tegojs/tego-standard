import { NAMESPACE } from '../../constants';

export const TENANT_ERROR_MESSAGES = {
  tenantSelectionRequired: 'Please select a tenant before continuing.',
  authenticationRequired: 'Please sign in to access tenant data.',
  accessPreviewInvalid: 'Unable to preview this collection. Check the selected collection and role actions.',
  accessConfigReadInvalid: 'Unable to read access rules. Check the selected data source and collection.',
  accessConfigValidationInvalid: 'Access rule validation failed. Check rule conditions and collection fields.',
  accessConfigReadConflict: 'The collection or access rules changed. Refresh and try again.',
  accessRevisionInvalid: 'Unable to read access rule history. Check the collection, revision and page selection.',
  accessRevisionUnavailable: 'The selected revision or its collection is unavailable. Refresh and try again.',
  accessPreviewConflict:
    'The collection or permissions changed, or this collection already uses the new access rules. Refresh and try again.',
  accessPreviewUnavailable: 'The selected data source or collection is unavailable. Refresh and select it again.',
  tenantAccessDenied:
    'You do not have access to the selected tenant. Select an available tenant or contact an administrator.',
  tenantUnavailable:
    'The selected tenant is unavailable or disabled. Select another tenant or contact an administrator.',
  tenantContextRequired:
    'No tenant is selected. Select a tenant and try again. If no tenant is available, contact an administrator.',
  viewTenantModeRequired:
    'This database view has no tenant visibility setting. Set its visibility explicitly before reading it.',
  viewTenantIdRequired: 'This tenant-scoped database view must expose a real tenantId column in its query result.',
  rawTenantQueryBlocked:
    'This raw query cannot be checked against tenant visibility. Use a configured collection instead.',
  recordUnavailable:
    'This record or a related record is not available in the current tenant. It may belong to another tenant or have been removed.',
  legacyRecordReadOnly:
    'This record is unassigned legacy data and is read-only. Ask an administrator to allow editing legacy data for this collection before trying again.',
  legacyRecordDeleteRequiresClaim:
    'This record is unassigned legacy data and cannot be deleted directly. Edit it first to assign it to the current tenant, then try deleting it again.',
  tenantOwnershipMove: 'Moving a record cannot change its tenant. Keep the record in the current tenant and try again.',
  parentTenantNotFound:
    'The selected parent tenant does not exist. Refresh the tenant list and select another parent tenant.',
  parentTenantDisabled: 'The selected parent tenant is disabled. Enable it or select another parent tenant.',
  tenantCycle: 'This tenant cannot be moved under itself or one of its descendants.',
  tenantHierarchyTooDeep: 'The tenant hierarchy is too deep. Select a higher-level parent tenant.',
  tenantHasChildren: 'This tenant has child tenants. Move or delete them before deleting this tenant.',
  tenantIsUserDefault: "This tenant is set as a user's default tenant. Reassign those users before deleting it.",
  tenantHasMembers: 'This tenant still has members. Remove all members before deleting it.',
  sortFieldUnavailable: 'The selected sort field is unavailable. Refresh the page or contact an administrator.',
  manyToManySortUnsupported: 'Sorting many-to-many associations is not supported.',
  associationNotSortable: 'This association cannot be sorted. Enable sorting for it and try again.',
} as const;

export type TenantError = keyof typeof TENANT_ERROR_MESSAGES;

export function translateTenantError(ctx: any, error: TenantError) {
  const message = TENANT_ERROR_MESSAGES[error];
  return typeof ctx?.t === 'function' ? ctx.t(message, { ns: NAMESPACE }) : message;
}
