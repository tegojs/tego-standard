import { DataTypes, Migration, parseCollectionName, snakeCase } from '@tego/server';

import { COLLECTION_NAME_APPROVAL_CARBON_COPY } from '../../common/constants';

function normalizeTableName(table: any) {
  return typeof table === 'string' ? table : table?.tableName || table?.name;
}

function getModel(db: any, collectionName: string) {
  try {
    return db.getCollection?.(collectionName)?.model || db.getModel?.(collectionName) || null;
  } catch {
    return null;
  }
}

function getRegisteredModel(db: any, collectionName: string) {
  try {
    return db.getModel?.(collectionName) || db.getCollection?.(collectionName)?.model || null;
  } catch {
    return db.getCollection?.(collectionName)?.model || null;
  }
}

function getPhysicalTableName(db: any, collectionName: string) {
  const model = getModel(db, collectionName);
  const modelTableName = normalizeTableName(model?.getTableName?.() || model?.tableName);
  return modelTableName || (db.options?.underscored ? snakeCase(collectionName) : collectionName);
}

function getPhysicalColumnName(db: any, collectionName: string, attributeName: string) {
  const model = getModel(db, collectionName);
  const attribute = model?.getAttributes?.()?.[attributeName] || model?.rawAttributes?.[attributeName];
  return attribute?.field || (db.options?.underscored ? snakeCase(attributeName) : attributeName);
}

async function hasTable(queryInterface: any, tableName: string) {
  const tables = await queryInterface.showAllTables();
  return tables.map(normalizeTableName).includes(tableName);
}

async function addIndexIfMissing(queryInterface: any, tableName: string, columnName: string, indexName: string) {
  const indexes = await queryInterface.showIndex(tableName);
  const exists = indexes.some((index) => {
    const fields = (index.fields || []).map((field: any) => field.attribute || field.name).filter(Boolean);
    return index.name === indexName || (fields.length === 1 && fields[0] === columnName);
  });

  if (!exists) {
    await queryInterface.addIndex(tableName, [columnName], { name: indexName });
  }
}

export async function backfillApprovalTenantIds(db: any) {
  const approvals = getRegisteredModel(db, 'approvals');
  const tenants = getRegisteredModel(db, 'tenants');
  if (!approvals || !tenants) return;

  const approvalRows = await approvals.findAll();
  const childModels = ['approvalExecutions', 'approvalRecords', COLLECTION_NAME_APPROVAL_CARBON_COPY]
    .map((name) => getRegisteredModel(db, name))
    .filter(Boolean);

  for (const approval of approvalRows) {
    const [dataSourceName, collectionName] = parseCollectionName(approval.get('collectionName'));
    if (dataSourceName !== 'main' || !collectionName) continue;

    const collection = db.getCollection?.(collectionName);
    if (!collection || !['tenantScoped', 'tenantInherited'].includes(collection.options?.tenancy)) continue;

    const source = await collection.repository?.findOne?.({
      filterByTk: approval.get('dataKey'),
      fields: ['tenantId'],
    });
    const tenantId = source?.get?.('tenantId') ?? source?.tenantId;
    if (tenantId === undefined || tenantId === null || tenantId === '') continue;

    const tenant = await tenants.findOne({ where: { id: tenantId, enabled: true } });
    if (!tenant) continue;

    const existingTenantId = approval.get('tenantId');
    if (existingTenantId !== undefined && existingTenantId !== null && `${existingTenantId}` !== `${tenantId}`) {
      continue;
    }

    if (existingTenantId === undefined || existingTenantId === null) {
      await approval.update({ tenantId }, { hooks: false });
    }
    for (const child of childModels) {
      await child.update({ tenantId }, { where: { approvalId: approval.get('id'), tenantId: null }, hooks: false });
    }
  }
}

export default class AddTenantFieldsToWorkflowApprovalMigration extends Migration {
  on = 'afterLoad';
  appVersion = '<1.6.23';

  async up() {
    const queryInterface = this.db.sequelize.getQueryInterface();
    const collectionNames = [
      'approvals',
      'approvalRecords',
      'approvalExecutions',
      COLLECTION_NAME_APPROVAL_CARBON_COPY,
    ];

    for (const collectionName of collectionNames) {
      const tableName = getPhysicalTableName(this.db, collectionName);
      if (!(await hasTable(queryInterface, tableName))) {
        this.app?.logger?.info?.(`[migration skipped] table ${tableName} does not exist`);
        continue;
      }

      const table = await queryInterface.describeTable(tableName);
      const tenantId = getPhysicalColumnName(this.db, collectionName, 'tenantId');

      if (!table[tenantId]) {
        await queryInterface.addColumn(tableName, tenantId, {
          type: DataTypes.STRING,
          allowNull: true,
        });
      }

      await addIndexIfMissing(queryInterface, tableName, tenantId, `${tableName}_tenant_id`);
    }

    await backfillApprovalTenantIds(this.db);
  }
}
