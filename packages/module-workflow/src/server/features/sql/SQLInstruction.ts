import { FlowNodeModel, Instruction, JOB_STATUS, Processor } from '../..';
import { checkSqlExecutionActor, checkSqlExecutionPermission } from '../../utils/sql-permission';
import { verifySqlFunctions, verifySqlTables } from './physical-tables';
import { assertSqlTenantBoundary } from './tenant-boundary';

export { assertSqlTenantBoundary } from './tenant-boundary';

function pickTenantTemplateState(state: Record<string, any> = {}) {
  const {
    currentTenant,
    currentTenantId,
    currentTenantDescendantIds,
    currentTenancyMode,
    currentLegacyDataTenantIds,
    tenantContextSource,
    actorUserId,
    impersonatedTenantId,
    isTenantImpersonation,
  } = state;

  return {
    ...(currentTenant !== undefined ? { currentTenant } : {}),
    ...(currentTenantId !== undefined ? { currentTenantId } : {}),
    ...(currentTenantDescendantIds !== undefined ? { currentTenantDescendantIds } : {}),
    ...(currentTenancyMode !== undefined ? { currentTenancyMode } : {}),
    ...(currentLegacyDataTenantIds !== undefined ? { currentLegacyDataTenantIds } : {}),
    ...(tenantContextSource !== undefined ? { tenantContextSource } : {}),
    ...(actorUserId !== undefined ? { actorUserId } : {}),
    ...(impersonatedTenantId !== undefined ? { impersonatedTenantId } : {}),
    ...(isTenantImpersonation !== undefined ? { isTenantImpersonation } : {}),
  };
}

function buildSqlTemplateRepositoryContext(repositoryContext: Record<string, any> = {}) {
  return {
    state: pickTenantTemplateState(repositoryContext.state),
    ...(Array.isArray(repositoryContext.stack) ? { stack: repositoryContext.stack } : {}),
  };
}

/**
 * SQL workflow instruction.
 *
 * Tenant isolation boundary:
 * - SQL is compiled to a parameterized, schema-qualified shared-table subset.
 * - Tenant/unknown tables, opaque expressions and indirect database behavior
 *   are rejected independently of role, tenant context and internal origin.
 * - Physical checks and execution share one transaction to pin object identity.
 * - Unlike Query/Select/Update/Destroy/Aggregate instructions which use the
 *   repository API and receive automatic tenant scoping, the SQL instruction
 *   operates at the raw database driver level.
 * - A tenant-safe subset of the restored repository context is exposed to SQL
 *   templates as `$repositoryContext` and `$tenantContext`, but this instruction
 *   does not infer or append tenant predicates. Unsupported SQL is rejected;
 *   accepted syntax is regenerated with bound literals and qualified tables.
 * - Tenant data must be accessed with repository-backed workflow instructions
 *   such as Query, Select, Update, or Aggregate. Shared collections remain
 *   available through SQL when their metadata identifies them as shared.
 *
 * Permission boundary:
 * - Only users with the `pm.workflow.sql` snippet (or root/admin via `pm.*`)
 *   may execute SQL instructions.
 * - For API-triggered workflows, the check is fail-closed: missing role
 *   information results in denial.
 * - Internal triggers (collection/schedule events) without httpContext are
 *   allowed because the SQL node was already permission-gated at creation
 *   time by the API-level check in nodes.ts.
 */
export default class extends Instruction {
  async run(node: FlowNodeModel, input, processor: Processor) {
    checkSqlExecutionPermission(processor);

    // @ts-ignore
    const { db } = this.workflow.app.dataSourceManager.dataSources.get(
      node.config.dataSource || 'main',
    ).collectionManager;
    if (!db) {
      throw new Error(`type of data source "${node.config.dataSource}" is not database`);
    }
    const repositoryContext = processor.getRepositoryContext();
    const templateRepositoryContext = buildSqlTemplateRepositoryContext(repositoryContext);
    const sql = processor
      .getParsedValue(node.config.sql || '', node.id, {
        $repositoryContext: templateRepositoryContext,
        $tenantContext: templateRepositoryContext.state,
      })
      .trim();
    if (!sql) {
      return {
        status: JOB_STATUS.RESOLVED,
      };
    }
    const plan = assertSqlTenantBoundary(db, sql);
    const execute = async (transaction) => {
      let searchPath;
      if (db.sequelize.getDialect() === 'postgres') {
        const [rows] = await db.sequelize.query("SELECT pg_catalog.current_setting('search_path') AS path", {
          transaction,
        });
        searchPath = rows[0].path;
        await db.sequelize.query("SELECT pg_catalog.set_config('search_path', 'pg_catalog', true)", { transaction });
      }
      let failed = false;
      let failure: unknown;
      let result;
      try {
        await verifySqlTables(db, plan, transaction);
        await checkSqlExecutionActor(processor);
        await verifySqlFunctions(db, plan, transaction);
        plan.assertCurrent();
        // Check live snippets immediately before executing, including after awaits.
        checkSqlExecutionPermission(processor);
        result = await db.sequelize.query(plan.sql, { bind: plan.bind, transaction });
      } catch (error) {
        failed = true;
        failure = error;
      }
      if (searchPath !== undefined) {
        try {
          await db.sequelize.query("SELECT pg_catalog.set_config('search_path', $1, true)", {
            bind: [searchPath],
            transaction,
          });
        } catch (error) {
          // An SQL error may already have aborted the transaction. Preserve it;
          // rollback restores LOCAL settings. JavaScript denials restore here.
          if (!failed) {
            failed = true;
            failure = error;
          }
        }
      }
      if (failed) throw failure;
      plan.assertCurrent();
      return result;
    };
    const transaction = this.workflow.useDataSourceTransaction(node.config.dataSource || 'main', processor.transaction);
    const result = transaction ? await execute(transaction) : await db.sequelize.transaction(execute);

    return {
      result,
      status: JOB_STATUS.RESOLVED,
    };
  }
}
