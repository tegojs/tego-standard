import { FlowNodeModel, Instruction, JOB_STATUS, Processor } from '../..';
import { checkSqlExecutionActor, checkSqlExecutionPermission } from '../../utils/sql-permission';
import { prepareSqlTemplate } from './template';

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
 * Trusted SQL authoring boundary:
 * - Authorized authors configure database-native SQL, including views, reports
 *   and writes. The driver receives that SQL without grammar restrictions or
 *   implicit table, tenant-predicate, search-path or transaction rewriting.
 * - SQL bypasses repository ACL and tenant filtering. Its authorized author is
 *   responsible for the statement's data scope; executing an approved workflow
 *   does not grant the trigger's caller permission to create or edit SQL.
 * - A tenant-safe subset of the restored repository context is exposed to SQL
 *   templates as `$repositoryContext` and `$tenantContext`, but this instruction
 *   does not infer or append tenant predicates. Template data is passed through
 *   Sequelize replacements, including legacy quoted-value placeholders, and
 *   cannot provide SQL fragments, identifiers or executable quoted bodies.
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
    const prepared = prepareSqlTemplate(node.config.sql || '', db.sequelize.getDialect(), (value) =>
      processor.getParsedValue(value, node.id, {
        $repositoryContext: templateRepositoryContext,
        $tenantContext: templateRepositoryContext.state,
      }),
    );
    if (!prepared.sql.trim()) {
      return {
        status: JOB_STATUS.RESOLVED,
      };
    }
    await checkSqlExecutionActor(processor);
    // Recheck live snippets after the asynchronous actor lookup.
    checkSqlExecutionPermission(processor);
    const transaction = this.workflow.useDataSourceTransaction(node.config.dataSource || 'main', processor.transaction);
    const result = await db.sequelize.query(prepared.sql, {
      ...(prepared.replacements ? { replacements: prepared.replacements } : {}),
      transaction,
    });

    return {
      result,
      status: JOB_STATUS.RESOLVED,
    };
  }
}
