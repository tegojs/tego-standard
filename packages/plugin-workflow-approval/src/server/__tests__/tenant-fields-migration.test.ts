import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createMockServer, type MockServer } from '@tachybase/test';
import { DataTypes, type MigrationContext } from '@tego/server';

import { COLLECTION_NAME_APPROVAL_CARBON_COPY } from '../../common/constants';
import TenantFieldsMigration from '../migrations/20260630120000-add-tenant-fields';

describe('workflow approval tenant fields migration', () => {
  let app: MockServer;

  beforeEach(async () => {
    app = await createMockServer();
  });

  afterEach(async () => {
    await app.destroy();
  });

  it('should add tenantId to approval runtime tables idempotently', async () => {
    const queryInterface = app.db.sequelize.getQueryInterface();
    const tableNames = ['approvals', 'approvalRecords', 'approvalExecutions', COLLECTION_NAME_APPROVAL_CARBON_COPY];

    for (const tableName of tableNames) {
      await queryInterface.createTable(tableName, {
        id: {
          type: DataTypes.INTEGER,
          primaryKey: true,
          autoIncrement: true,
        },
        createdAt: {
          type: DataTypes.DATE,
        },
        updatedAt: {
          type: DataTypes.DATE,
        },
      });
    }

    const migration = new TenantFieldsMigration({ db: app.db } as MigrationContext);
    migration.context.app = app;

    await migration.up();
    await migration.up();

    for (const tableName of tableNames) {
      const table = await queryInterface.describeTable(tableName);
      expect(table.tenantId).toBeDefined();
    }
  });

  it('should use physical identifiers when database naming is underscored', async () => {
    await app.destroy();
    app = await createMockServer({ database: { underscored: true } });
    const queryInterface = app.db.sequelize.getQueryInterface();
    const tableNames = ['approvals', 'approval_records', 'approval_executions', 'approval_carbon_copy'];

    for (const tableName of tableNames) {
      await queryInterface.createTable(tableName, {
        id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
        created_at: { type: DataTypes.DATE },
        updated_at: { type: DataTypes.DATE },
      });
    }

    const migration = new TenantFieldsMigration({ db: app.db } as MigrationContext);
    migration.context.app = app;

    await migration.up();

    for (const tableName of tableNames) {
      const table = await queryInterface.describeTable(tableName);
      expect(table.tenant_id).toBeDefined();
    }
  });

  it.each(['1.6.23', '1.6.69'])(
    'backfills through the installed-version migration selection from %s',
    async (installedVersion) => {
      const source = app.db.collection({
        name: 'legacyApprovalSource',
        tenancy: 'tenantScoped',
        fields: [
          { name: 'tenantId', type: 'string' },
          { name: 'title', type: 'string' },
        ],
      });
      const inheritedSource = app.db.collection({
        name: 'inheritedApprovalSource',
        tenancy: 'tenantInherited',
        fields: [
          { name: 'tenantId', type: 'string' },
          { name: 'title', type: 'string' },
        ],
      });
      const sharedSource = app.db.collection({
        name: 'sharedApprovalSource',
        tenancy: 'shared',
        fields: [
          { name: 'tenantId', type: 'string' },
          { name: 'title', type: 'string' },
        ],
      });
      app.db.collection({
        name: 'tenants',
        fields: [
          { name: 'id', type: 'string', primaryKey: true },
          { name: 'enabled', type: 'boolean' },
        ],
      });
      app.db.collection({
        name: 'approvals',
        fields: [
          { name: 'collectionName', type: 'string' },
          { name: 'dataKey', type: 'string' },
          { name: 'tenantId', type: 'string' },
        ],
      });
      app.db.collection({
        name: 'approvalExecutions',
        fields: [
          { name: 'approvalId', type: 'integer' },
          { name: 'tenantId', type: 'string' },
        ],
      });
      app.db.collection({
        name: 'approvalRecords',
        fields: [
          { name: 'approvalId', type: 'integer' },
          { name: 'tenantId', type: 'string' },
        ],
      });
      app.db.collection({
        name: COLLECTION_NAME_APPROVAL_CARBON_COPY,
        fields: [
          { name: 'approvalId', type: 'integer' },
          { name: 'tenantId', type: 'string' },
        ],
      });
      await app.db.sync();

      await app.db.getRepository('tenants').create({ values: { id: 'tenant-a', enabled: true } });
      const sourceRecord = await source.model.create({ tenantId: 'tenant-a', title: 'source' });
      const inheritedRecord = await inheritedSource.model.create({ tenantId: 'tenant-a', title: 'inherited' });
      const sharedRecord = await sharedSource.model.create({ tenantId: 'tenant-a', title: 'shared' });
      const unownedRecord = await source.model.create({ tenantId: null, title: 'unowned' });

      const createApproval = (values) => app.db.getRepository('approvals').create({ values });
      const approval = await createApproval({
        collectionName: source.name,
        dataKey: `${sourceRecord.get('id')}`,
        tenantId: null,
      });
      const inheritedApproval = await createApproval({
        collectionName: inheritedSource.name,
        dataKey: `${inheritedRecord.get('id')}`,
        tenantId: null,
      });
      const unownedApproval = await createApproval({
        collectionName: source.name,
        dataKey: `${unownedRecord.get('id')}`,
        tenantId: null,
      });
      const missingApproval = await createApproval({ collectionName: source.name, dataKey: 'missing', tenantId: null });
      const sharedApproval = await createApproval({
        collectionName: sharedSource.name,
        dataKey: `${sharedRecord.get('id')}`,
        tenantId: null,
      });
      const externalApproval = await createApproval({
        collectionName: `external:${source.name}`,
        dataKey: `${sourceRecord.get('id')}`,
        tenantId: null,
      });
      const existingOwnerApproval = await createApproval({
        collectionName: source.name,
        dataKey: `${sourceRecord.get('id')}`,
        tenantId: 'tenant-a',
      });
      const conflictingOwnerApproval = await createApproval({
        collectionName: source.name,
        dataKey: `${sourceRecord.get('id')}`,
        tenantId: 'tenant-b',
      });

      await app.db
        .getRepository('approvalExecutions')
        .create({ values: { approvalId: approval.get('id'), tenantId: null } });
      await app.db
        .getRepository('approvalRecords')
        .create({ values: { approvalId: approval.get('id'), tenantId: null } });
      await app.db.getRepository('approvalRecords').create({
        values: { approvalId: approval.get('id'), tenantId: 'tenant-existing-child' },
      });
      await app.db.getRepository(COLLECTION_NAME_APPROVAL_CARBON_COPY).create({
        values: { approvalId: approval.get('id'), tenantId: null },
      });
      await app.db.getRepository('approvalExecutions').create({
        values: { approvalId: inheritedApproval.get('id'), tenantId: null },
      });
      await app.db.getRepository(COLLECTION_NAME_APPROVAL_CARBON_COPY).create({
        values: { approvalId: inheritedApproval.get('id'), tenantId: null },
      });
      await app.db.getRepository('approvalRecords').create({
        values: { approvalId: inheritedApproval.get('id'), tenantId: null },
      });
      await app.db.getRepository('approvalRecords').create({
        values: { approvalId: existingOwnerApproval.get('id'), tenantId: null },
      });
      await app.db.getRepository('approvalRecords').create({
        values: { approvalId: conflictingOwnerApproval.get('id'), tenantId: null },
      });

      // The deployed migration loader consumes compiled JS outside Vite's TS loader.
      const compiled = await mkdtemp(path.join(tmpdir(), 'tego-approval-migrations-'));
      const require = createRequire(path.resolve(process.cwd(), 'node_modules/@tego/devkit/package.json'));
      const { build } = require('esbuild');
      const server = createRequire(path.resolve(__dirname, '../../../package.json')).resolve('@tego/server');
      await build({
        entryPoints: [
          path.resolve(__dirname, '../migrations/20260630120000-add-tenant-fields.ts'),
          path.resolve(__dirname, '../migrations/20261224000000-backfill-approval-tenant-ids.ts'),
        ],
        outdir: compiled,
        bundle: true,
        platform: 'node',
        format: 'cjs',
        plugins: [
          {
            name: 'installed-server',
            setup(build) {
              build.onResolve({ filter: /^@tego\/server$/ }, () => ({ path: server, external: true }));
            },
          },
        ],
      });
      const version = vi.spyOn(app.version, 'get').mockResolvedValue(installedVersion);
      try {
        const migrations = await app.loadMigrations({
          directory: compiled.replaceAll('\\', '/'),
          namespace: '@tachybase/plugin-workflow-approval',
        });
        expect(migrations.afterLoad.map((item) => item.name)).toContain(
          '20261224000000-backfill-approval-tenant-ids/@tachybase/plugin-workflow-approval',
        );
        expect(migrations.afterLoad.map((item) => item.name)).not.toContain(
          '20260630120000-add-tenant-fields/@tachybase/plugin-workflow-approval',
        );
        const migrator = app.db.createMigrator({ migrations: migrations.afterLoad });
        await migrator.up();
        await migrator.up();
      } finally {
        version.mockRestore();
        await rm(compiled, { recursive: true, force: true });
      }

      const [rows] = await app.db.sequelize.query('SELECT id, tenantId FROM approvals ORDER BY id');
      const [recordRows] = await app.db.sequelize.query('SELECT approvalId, tenantId FROM approvalRecords ORDER BY id');
      const [executionRows] = await app.db.sequelize.query(
        'SELECT approvalId, tenantId FROM approvalExecutions ORDER BY id',
      );
      const [carbonCopyRows] = await app.db.sequelize.query(
        `SELECT approvalId, tenantId FROM ${COLLECTION_NAME_APPROVAL_CARBON_COPY} ORDER BY id`,
      );
      expect(rows).toEqual([
        { id: approval.get('id'), tenantId: 'tenant-a' },
        { id: inheritedApproval.get('id'), tenantId: 'tenant-a' },
        { id: unownedApproval.get('id'), tenantId: null },
        { id: missingApproval.get('id'), tenantId: null },
        { id: sharedApproval.get('id'), tenantId: null },
        { id: externalApproval.get('id'), tenantId: null },
        { id: existingOwnerApproval.get('id'), tenantId: 'tenant-a' },
        { id: conflictingOwnerApproval.get('id'), tenantId: 'tenant-b' },
      ]);
      expect(recordRows).toEqual([
        { approvalId: approval.get('id'), tenantId: 'tenant-a' },
        { approvalId: approval.get('id'), tenantId: 'tenant-existing-child' },
        { approvalId: inheritedApproval.get('id'), tenantId: 'tenant-a' },
        { approvalId: existingOwnerApproval.get('id'), tenantId: 'tenant-a' },
        { approvalId: conflictingOwnerApproval.get('id'), tenantId: null },
      ]);
      expect(executionRows).toEqual([
        { approvalId: approval.get('id'), tenantId: 'tenant-a' },
        { approvalId: inheritedApproval.get('id'), tenantId: 'tenant-a' },
      ]);
      expect(carbonCopyRows).toEqual([
        { approvalId: approval.get('id'), tenantId: 'tenant-a' },
        { approvalId: inheritedApproval.get('id'), tenantId: 'tenant-a' },
      ]);
    },
  );
});
