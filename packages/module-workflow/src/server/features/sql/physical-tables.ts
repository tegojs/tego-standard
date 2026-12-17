import { quoteSqlIdentifier, sqlBoundaryError, type SqlPlan, type SqlTable } from './tenant-boundary';

/** SQLite folds ASCII identifier letters, including names stored in foreign-key declarations. */
function sqliteIdentifierKey(name: string): string {
  return name.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

/** Inspect the execution connection, since SQLite permits overriding builtins per connection. */
export async function verifySqlFunctions(db: any, plan: SqlPlan, transaction: any) {
  if (db.sequelize.getDialect() !== 'sqlite' || !plan.functions.length) return;
  const [rows] = await db.sequelize.query('PRAGMA function_list', { transaction });
  if (!Array.isArray(rows)) sqlBoundaryError('SQLite function metadata is unavailable');
  for (const { name, arity } of plan.functions) {
    const matching = rows.filter(
      (row) =>
        typeof row.name === 'string' && row.name.toLowerCase() === name && (row.narg === arity || row.narg === -1),
    );
    // A builtin row remains present when a custom function shadows it. Do not
    // merely check that the builtin exists. / 覆盖注册不会移除内置函数元数据。
    if (!matching.some((row) => row.builtin === 1) || matching.some((row) => row.builtin !== 1))
      sqlBoundaryError(`SQLite function ${name}/${arity} is unavailable or overridden`);
  }
  plan.assertCurrent();
}

/** Verify physical objects on the same transaction/connection as the statement. */
export async function verifySqlTables(db: any, plan: SqlPlan, transaction: any) {
  const dialect = db.sequelize.getDialect();
  const query = async (sql: string, bind: unknown[] = []) => {
    const [rows] = await db.sequelize.query(sql, { bind, transaction });
    plan.assertCurrent();
    return rows as any[];
  };
  const tableKey = (schema: string, name: string) => JSON.stringify([schema, name]);
  const tables = [...new Map(plan.tables.map((table) => [tableKey(table.schema, table.name), table])).values()];
  const visited = new Set<string>();
  const collectionGuards: Array<() => void> = [];
  const assertPlanCurrent = plan.assertCurrent;
  plan.assertCurrent = () => {
    assertPlanCurrent();
    collectionGuards.forEach((guard) => guard());
  };
  function related(schema: string, name: string, write = false): SqlTable {
    const candidates = [...db.collections.values()].filter((collection: any) => {
      const physical = collection.model.getTableName();
      return (
        (dialect === 'sqlite'
          ? sqliteIdentifierKey(typeof physical === 'string' ? physical : physical.tableName) ===
            sqliteIdentifierKey(name)
          : (typeof physical === 'string' ? physical : physical.tableName) === name) &&
        ((typeof physical === 'object' && physical.schema) ||
          (dialect === 'sqlite'
            ? 'main'
            : dialect === 'postgres'
              ? db.options.schema || 'public'
              : db.options.database)) === schema
      );
    }) as any[];
    if (candidates.length !== 1) sqlBoundaryError('unconfigured foreign-key target');
    const collection = candidates[0];
    const physical = collection.model.getTableName();
    const physicalName = typeof physical === 'string' ? physical : physical.tableName;
    const physicalSchema = (typeof physical === 'object' && physical.schema) || schema;
    const tenancy = collection.options.tenancy;
    if (tenancy != null && tenancy !== 'shared')
      sqlBoundaryError('foreign-key path reaches a tenant-aware or unknown collection');
    collectionGuards.push(() => {
      const current = collection.model.getTableName();
      if (
        db.collections.get(collection.name) !== collection ||
        collection.options.tenancy !== tenancy ||
        (typeof current === 'string' ? current : current.tableName) !== physicalName ||
        ((typeof current === 'object' && current.schema) || schema) !== physicalSchema
      )
        sqlBoundaryError('foreign-key collection metadata changed');
    });
    return {
      collection,
      schema: physicalSchema,
      name: physicalName,
      write,
      quoted: `${quoteSqlIdentifier(dialect, physicalSchema)}.${quoteSqlIdentifier(dialect, physicalName)}`,
    };
  }
  // A relation used as both source and target must receive the stronger write checks.
  for (const table of tables)
    table.write = plan.tables.some((ref) => ref.schema === table.schema && ref.name === table.name && ref.write);
  for (const table of tables) {
    await verify(table);
  }
  collectionGuards.forEach((guard) => guard());

  async function verify(table: SqlTable) {
    const key = JSON.stringify([table.schema, table.name, table.write]);
    if (visited.has(key)) return;
    visited.add(key);
    if (dialect === 'sqlite') await sqlite(table);
    else if (dialect === 'postgres') await postgres(table);
    else await mysql(table);
  }

  async function sqlite(table: SqlTable) {
    if (table.schema !== 'main') sqlBoundaryError('only the configured SQLite main schema is supported');
    const rows = await query('SELECT type, sql FROM main.sqlite_master WHERE name = $1 COLLATE NOCASE', [table.name]);
    if (rows.length !== 1 || rows[0].type !== 'table' || !/^CREATE\s+TABLE\s/i.test(rows[0].sql || ''))
      sqlBoundaryError('views, virtual tables and missing base tables are unsupported');
    // Generated expressions/custom collations can execute application functions on SELECT too.
    const definition = rows[0].sql;
    if (/\bGENERATED\b|\bAS\s*\(|\bCOLLATE\b/i.test(definition))
      sqlBoundaryError('computed columns or custom collations are unsupported');
    if (!table.write) return;
    const triggers = await query(
      "SELECT name FROM main.sqlite_master WHERE type = 'trigger' AND tbl_name = $1 COLLATE NOCASE UNION ALL SELECT name FROM sqlite_temp_master WHERE type = 'trigger' AND tbl_name = $1 COLLATE NOCASE",
      [table.name],
    );
    if (triggers.length || /\bCHECK\s*\(|\bDEFAULT\s*\(/i.test(definition))
      sqlBoundaryError('write triggers, checks or expression defaults are unsupported');
    const indexes = await query(
      "SELECT sql FROM main.sqlite_master WHERE type = 'index' AND tbl_name = $1 COLLATE NOCASE",
      [table.name],
    );
    if (indexes.some((index) => /\bCOLLATE\b/i.test(index.sql || '')))
      sqlBoundaryError('custom collations are unsupported');
    if (table.write && indexes.some((index) => /\bWHERE\b|\w\s*\([^)]*\(/i.test(index.sql || '')))
      sqlBoundaryError('expression and partial indexes are unsupported on writes');
    // Inspect both directions: cascading from a shared parent is an implicit tenant write.
    const all = await query("SELECT name FROM main.sqlite_master WHERE type = 'table'");
    for (const row of all) {
      const foreignKeys = await query("SELECT * FROM pragma_foreign_key_list($1, 'main')", [row.name]);
      for (const key of foreignKeys) {
        if (sqliteIdentifierKey(row.name) === sqliteIdentifierKey(table.name)) await verify(related('main', key.table));
        if (sqliteIdentifierKey(key.table) === sqliteIdentifierKey(table.name)) {
          const modifiesChild = [key.on_update, key.on_delete].some(
            (action) => !['NO ACTION', 'RESTRICT'].includes(action),
          );
          if (modifiesChild) await verify(related('main', row.name, true));
        }
      }
    }
  }

  async function postgres(table: SqlTable) {
    // ONLY avoids silently locking/traversing inherited descendants. The lock pins
    // the exact relation against DDL until the caller's transaction finishes.
    await query(`LOCK TABLE ONLY ${table.quoted} IN ${table.write ? 'ROW EXCLUSIVE' : 'ACCESS SHARE'} MODE`);
    const rows = await query(
      `
      SELECT c.oid, c.relkind, c.relrowsecurity, c.relforcerowsecurity,
        EXISTS (SELECT 1 FROM pg_catalog.pg_inherits i WHERE i.inhrelid=c.oid OR i.inhparent=c.oid) AS inherited,
        EXISTS (SELECT 1 FROM pg_catalog.pg_rewrite r WHERE r.ev_class=c.oid) AS rules,
        EXISTS (SELECT 1 FROM pg_catalog.pg_trigger t WHERE t.tgrelid=c.oid AND NOT (t.tgisinternal AND EXISTS (
          SELECT 1 FROM pg_catalog.pg_constraint k WHERE k.oid=t.tgconstraint AND k.contype='f'
        ))) AS triggers,
        EXISTS (SELECT 1 FROM pg_catalog.pg_constraint k WHERE k.conrelid=c.oid AND k.contype IN ('c','x')) AS constraints,
        EXISTS (
          SELECT 1 FROM pg_catalog.pg_index i WHERE i.indrelid=c.oid AND
            (i.indexprs IS NOT NULL OR i.indpred IS NOT NULL OR EXISTS (
              SELECT 1 FROM pg_catalog.pg_opclass op JOIN pg_catalog.pg_namespace n ON n.oid=op.opcnamespace
              WHERE op.oid=ANY(i.indclass) AND n.nspname<>'pg_catalog'
            ))
        ) AS executable_indexes,
        EXISTS (
          SELECT 1 FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_type t ON t.oid=a.atttypid
          JOIN pg_catalog.pg_namespace n ON n.oid=t.typnamespace
          WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped AND
            (a.attgenerated<>'' OR n.nspname<>'pg_catalog' OR t.typtype<>'b' OR
             t.typname NOT IN ('int2','int4','int8','float4','float8','numeric','bool','text','varchar','bpchar','date','timestamp','timestamptz','time','timetz','json','jsonb','uuid','bytea') OR
             (a.attcollation<>0 AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_collation co JOIN pg_catalog.pg_namespace cn ON cn.oid=co.collnamespace WHERE co.oid=a.attcollation AND cn.nspname='pg_catalog')))
        ) AS custom_columns,
        EXISTS (
          SELECT 1 FROM pg_catalog.pg_attrdef d
          WHERE d.adrelid=c.oid AND EXISTS (
            SELECT 1 FROM pg_catalog.pg_depend dep
            WHERE dep.classid='pg_catalog.pg_attrdef'::pg_catalog.regclass AND dep.objid=d.oid AND
             ((dep.refclassid='pg_catalog.pg_proc'::pg_catalog.regclass AND NOT EXISTS (
                SELECT 1 FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
                WHERE p.oid=dep.refobjid AND n.nspname='pg_catalog' AND p.prolang IN (12,13)
              )) OR (dep.refclassid='pg_catalog.pg_operator'::pg_catalog.regclass AND NOT EXISTS (
                SELECT 1 FROM pg_catalog.pg_operator op JOIN pg_catalog.pg_namespace n ON n.oid=op.oprnamespace
                WHERE op.oid=dep.refobjid AND n.nspname='pg_catalog'
              )) OR (dep.refclassid='pg_catalog.pg_type'::pg_catalog.regclass AND NOT EXISTS (
                SELECT 1 FROM pg_catalog.pg_type typ JOIN pg_catalog.pg_namespace n ON n.oid=typ.typnamespace
                WHERE typ.oid=dep.refobjid AND n.nspname='pg_catalog'
              )) OR (dep.refclassid='pg_catalog.pg_class'::pg_catalog.regclass AND dep.refobjid<>c.oid AND NOT EXISTS (
                SELECT 1 FROM pg_catalog.pg_class s JOIN pg_catalog.pg_depend own ON own.objid=s.oid
                WHERE s.oid=dep.refobjid AND s.relkind='S' AND own.refobjid=c.oid AND own.deptype IN ('a','i')
              )))
          )
        ) AS custom_defaults
      FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname=$1 AND c.relname=$2`,
      [table.schema, table.name],
    );
    const row = rows[0];
    if (
      rows.length !== 1 ||
      row.relkind !== 'r' ||
      row.relrowsecurity ||
      row.relforcerowsecurity ||
      row.rules ||
      row.custom_columns
    )
      sqlBoundaryError('views, foreign/partitioned tables, row policies or executable columns are unsupported');
    if (row.executable_indexes)
      sqlBoundaryError('executable index expressions or custom operator classes are unsupported');
    if (table.write && (row.triggers || row.constraints || row.custom_defaults))
      sqlBoundaryError('writes with triggers, executable constraints or defaults are unsupported');
    if (!table.write) return;
    const foreignKeys = await query(
      `
      SELECT k.conrelid, k.confrelid, k.confupdtype, k.confdeltype,
        sn.nspname AS source_schema, s.relname AS source_name,
        tn.nspname AS target_schema, t.relname AS target_name
      FROM pg_catalog.pg_constraint k
      JOIN pg_catalog.pg_class s ON s.oid=k.conrelid JOIN pg_catalog.pg_namespace sn ON sn.oid=s.relnamespace
      JOIN pg_catalog.pg_class t ON t.oid=k.confrelid JOIN pg_catalog.pg_namespace tn ON tn.oid=t.relnamespace
      WHERE k.contype='f' AND (k.conrelid=$1 OR k.confrelid=$1)`,
      [row.oid],
    );
    for (const key of foreignKeys) {
      if (String(key.conrelid) === String(row.oid)) await verify(related(key.target_schema, key.target_name));
      if (
        String(key.confrelid) === String(row.oid) &&
        [key.confupdtype, key.confdeltype].some((action) => !['a', 'r'].includes(action))
      )
        await verify(related(key.source_schema, key.source_name, true));
    }
  }

  async function mysql(table: SqlTable) {
    if (table.schema !== db.options.database) sqlBoundaryError('cross-database access is unsupported');
    async function inspect() {
      const rows = await query(
        `SELECT TABLE_TYPE AS kind, ENGINE AS engine FROM information_schema.TABLES WHERE TABLE_SCHEMA=$1 AND TABLE_NAME=$2`,
        [table.schema, table.name],
      );
      if (rows.length !== 1 || rows[0].kind !== 'BASE TABLE' || rows[0].engine !== 'InnoDB')
        sqlBoundaryError('only ordinary InnoDB base tables are supported');
    }
    await inspect();
    // Acquire InnoDB's transaction-duration metadata lock, then verify again.
    await query(`SELECT 1 FROM ${table.quoted} LIMIT 0`);
    await inspect();
    const columns = await query(
      `SELECT EXTRA AS extra, COLUMN_DEFAULT AS default_value FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=$1 AND TABLE_NAME=$2`,
      [table.schema, table.name],
    );
    if (columns.some((column) => /GENERATED/i.test(column.extra || '')))
      sqlBoundaryError('generated columns or defaults are unsupported');
    if (!table.write) return;
    if (
      dialect === 'mariadb' &&
      columns.some((column) => {
        const value = column.default_value;
        return (
          value != null &&
          !/^(?:NULL|[-+]?\d+(?:\.\d+)?|'(?:[^']|'')*'|current_timestamp(?:\(\d*\))?)$/i.test(String(value))
        );
      })
    )
      sqlBoundaryError('unverified expression defaults are unsupported');
    const triggers = await query(
      `SELECT TRIGGER_NAME FROM information_schema.TRIGGERS WHERE EVENT_OBJECT_SCHEMA=$1 AND EVENT_OBJECT_TABLE=$2`,
      [table.schema, table.name],
    );
    const constraints = await query(
      `SELECT CONSTRAINT_NAME FROM information_schema.TABLE_CONSTRAINTS WHERE TABLE_SCHEMA=$1 AND TABLE_NAME=$2 AND CONSTRAINT_TYPE='CHECK'`,
      [table.schema, table.name],
    );
    if (triggers.length || constraints.length) sqlBoundaryError('writes with triggers or checks are unsupported');
    const foreignKeys = await query(
      `
      SELECT TABLE_NAME AS source_name, CONSTRAINT_SCHEMA AS source_schema, REFERENCED_TABLE_NAME AS target_name,
        UNIQUE_CONSTRAINT_SCHEMA AS target_schema, UPDATE_RULE AS update_rule, DELETE_RULE AS delete_rule
      FROM information_schema.REFERENTIAL_CONSTRAINTS
      WHERE (CONSTRAINT_SCHEMA=$1 AND TABLE_NAME=$2) OR (UNIQUE_CONSTRAINT_SCHEMA=$1 AND REFERENCED_TABLE_NAME=$2)`,
      [table.schema, table.name],
    );
    for (const key of foreignKeys) {
      if (key.source_schema === table.schema && key.source_name === table.name)
        await verify(related(key.target_schema, key.target_name));
      if (
        key.target_schema === table.schema &&
        key.target_name === table.name &&
        [key.update_rule, key.delete_rule].some((action) => !['NO ACTION', 'RESTRICT'].includes(action))
      )
        await verify(related(key.source_schema, key.source_name, true));
    }
  }
}
