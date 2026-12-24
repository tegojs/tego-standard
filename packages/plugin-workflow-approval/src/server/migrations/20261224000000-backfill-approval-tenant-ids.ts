import { Migration } from '@tego/server';

import { backfillApprovalTenantIds } from './20260630120000-add-tenant-fields';

/** Revisit installs whose schema migration already ran before tenant backfill was added. */
export default class BackfillApprovalTenantIdsMigration extends Migration {
  on = 'afterLoad';
  appVersion = '<1.6.70';

  async up() {
    await backfillApprovalTenantIds(this.db);
  }
}
