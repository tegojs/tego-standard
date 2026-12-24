/**
 * Compile the supported SQL subset instead of executing the original text after a
 * table-name check. Parser tableList is dependency information, not an authority:
 * functions, writable CTEs, comments and server-side objects can hide more work.
 * / 表清单不是安全边界；只重新生成已验证的语法，不执行原始文本。
 */
export function sqlBoundaryError(detail: string): never {
  throw new Error(
    `SQL workflow instructions cannot verify tenant visibility: ${detail}. Use repository-based workflow instructions for tenant data.`,
  );
}

/** Preserve identifier identity; ORM quoteIdentifier implementations may strip embedded quotes. */
export function quoteSqlIdentifier(dialect: string, name: string): string {
  if (!['postgres', 'sqlite', 'mysql', 'mariadb'].includes(dialect)) sqlBoundaryError('unsupported database dialect');
  if (typeof name !== 'string' || !name || name.includes('\0')) sqlBoundaryError('invalid identifier');
  const delimiter = dialect === 'postgres' ? '"' : '`';
  return `${delimiter}${name.split(delimiter).join(delimiter + delimiter)}${delimiter}`;
}

export interface SqlTable {
  collection: any;
  schema: string;
  name: string;
  quoted: string;
  write: boolean;
}

export interface SqlPlan {
  sql: string;
  bind: unknown[];
  tables: SqlTable[];
  functions: Array<{ name: string; arity: number }>;
  assertCurrent(): void;
}

const TENANT_MODES = new Set(['tenantScoped', 'tenantInherited']);
const BINARY_OPERATORS = new Set([
  '=',
  '!=',
  '<>',
  '<',
  '<=',
  '>',
  '>=',
  '+',
  '-',
  '*',
  '/',
  '%',
  'AND',
  'OR',
  'LIKE',
  'NOT LIKE',
  'IS',
  'IS NOT',
  'IN',
  'NOT IN',
  'BETWEEN',
  'NOT BETWEEN',
]);
const FUNCTIONS = new Set([
  'COUNT',
  'SUM',
  'AVG',
  'MIN',
  'MAX',
  'ABS',
  'ROUND',
  'LOWER',
  'UPPER',
  'LENGTH',
  'COALESCE',
  'NULLIF',
]);

function keys(value: any, allowed: string[]) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) sqlBoundaryError('unsupported syntax');
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key) && value[key] != null && value[key] !== false)
      sqlBoundaryError(`unsupported SQL clause ${key}`);
  }
}

/** Preserve SQL string values despite differences in the legacy parsers' escaping rules. */
function captureLiterals(sql: string) {
  const literals = new Map<string, string>();
  const identifiers = new Map<string, string>();
  let text = '';
  for (let i = 0; i < sql.length; ) {
    if (sql.startsWith('--', i) || sql.startsWith('/*', i) || sql[i] === '#' || sql[i] === '$') {
      sqlBoundaryError('comments, dollar quoting and SQL variables are unsupported');
    }
    if (sql[i] !== "'") {
      // Quoted identifiers must remain identifiers, including embedded apostrophes.
      if (sql[i] === '"' || sql[i] === '`') {
        const quote = sql[i++];
        let identifier = '';
        let closed = false;
        while (i < sql.length) {
          const char = sql[i++];
          if (char === quote) {
            if (sql[i] === quote) {
              identifier += sql[i++];
            } else {
              closed = true;
              break;
            }
          } else identifier += char;
        }
        if (!closed) sqlBoundaryError('unterminated identifier');
        const marker = `workflow_sql_identifier_${identifiers.size}`;
        identifiers.set(marker, identifier);
        text += marker;
      } else text += sql[i++];
      continue;
    }
    if (i && /[\w]/.test(sql[i - 1])) sqlBoundaryError('prefixed string literals are unsupported');
    i++;
    let value = '';
    let closed = false;
    while (i < sql.length) {
      const char = sql[i++];
      if (char === '\\') sqlBoundaryError('use standard quoted strings without backslash escapes');
      if (char === "'") {
        if (sql[i] === "'") {
          value += "'";
          i++;
        } else {
          closed = true;
          break;
        }
      } else value += char;
    }
    if (!closed) sqlBoundaryError('unterminated string');
    const marker = `workflow_sql_literal_${literals.size}`;
    literals.set(marker, value);
    text += `'${marker}'`;
  }
  return { text, literals, identifiers };
}

/** Lex only for output names and ordinal parser compatibility; expressions still compile from the checked AST. */
function sqlTokens(sql: string) {
  const tokens: Array<{ text: string; start: number; end: number; depth: number }> = [];
  const pattern = /'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|[A-Za-z_][A-Za-z_0-9]*|\d+(?:\.\d+)?|[^\s]/g;
  let depth = 0;
  for (const match of sql.matchAll(pattern)) {
    if (match[0] === ')') depth--;
    tokens.push({ text: match[0], start: match.index!, end: match.index! + match[0].length, depth });
    if (match[0] === '(') depth++;
  }
  return tokens;
}

function selectProjectionTexts(sql: string) {
  const tokens = sqlTokens(sql);
  return tokens.flatMap((token, index) => {
    if (token.text.toUpperCase() !== 'SELECT') return [];
    const columns: string[] = [];
    let start = tokens[index + 1]?.start ?? sql.length;
    if (tokens[index + 1]?.text.toUpperCase() === 'DISTINCT') start = tokens[index + 2]?.start ?? sql.length;
    for (let i = index + 1; i <= tokens.length; i++) {
      const next = tokens[i];
      const end =
        !next ||
        next.depth < token.depth ||
        (next.depth === token.depth &&
          /^(FROM|WHERE|GROUP|HAVING|ORDER|LIMIT|UNION|INTERSECT|EXCEPT|;)$/i.test(next.text));
      if (end || (next.depth === token.depth && next.text === ',')) {
        columns.push(sql.slice(start, next?.start ?? sql.length).trim());
        if (end) break;
        start = next.end;
      }
    }
    return [columns];
  });
}

function normalizeGroupOrdinals(sql: string) {
  const tokens = sqlTokens(sql);
  const ordinals = new Map<string, number>();
  const edits: Array<{ start: number; end: number; marker: string }> = [];
  for (let i = 0; i < tokens.length - 2; i++) {
    if (tokens[i].text.toUpperCase() !== 'GROUP' || tokens[i + 1].text.toUpperCase() !== 'BY') continue;
    const depth = tokens[i].depth;
    let start = i + 2;
    for (let j = start; j <= tokens.length; j++) {
      const token = tokens[j];
      const end =
        !token ||
        token.depth < depth ||
        (token.depth === depth && /^(HAVING|ORDER|LIMIT|UNION|INTERSECT|EXCEPT|;)$/i.test(token.text));
      if (end || (token.depth === depth && token.text === ',')) {
        if (j === start + 1 && /^\d+$/.test(tokens[start].text)) {
          const value = Number(tokens[start].text);
          let marker = 'workflow_sql_ordinal_' + ordinals.size;
          while (sql.includes(marker)) marker += '_';
          ordinals.set(marker, value);
          edits.push({ ...tokens[start], marker });
        }
        if (end) break;
        start = j + 1;
      }
    }
  }
  for (const edit of edits.reverse()) sql = sql.slice(0, edit.start) + edit.marker + sql.slice(edit.end);
  return { text: sql, ordinals };
}

/** Returns a parameterized, schema-qualified statement and its live metadata guard. */
export function assertSqlTenantBoundary(db: any, sql: string): SqlPlan {
  const dialect = db.sequelize.getDialect();
  if (!['postgres', 'sqlite', 'mysql', 'mariadb'].includes(dialect)) sqlBoundaryError('unsupported database dialect');
  const quote = (name: string) => quoteSqlIdentifier(dialect, name);
  const captured = captureLiterals(sql);
  const { literals, identifiers } = captured;
  const { text, ordinals } = normalizeGroupOrdinals(captured.text);
  const projections = selectProjectionTexts(sql);
  let projectionIndex = 0;
  let ast: any;
  try {
    ast = db.queryInterface.parseSQL(text).ast;
  } catch {
    sqlBoundaryError('unsupported or unparseable statement');
  }
  function restoreIdentifiers(value: any): any {
    if (typeof value === 'string') return identifiers.get(value) ?? value;
    if (Array.isArray(value)) return value.map(restoreIdentifiers);
    if (value && typeof value === 'object') {
      for (const key of Object.keys(value)) value[key] = restoreIdentifiers(value[key]);
    }
    return value;
  }
  ast = restoreIdentifiers(ast);
  if (Array.isArray(ast)) {
    if (ast.length !== 1) sqlBoundaryError('only one statement is allowed');
    [ast] = ast;
  }
  // modelCollection may retain superseded Collection instances after a schema reload.
  const collections = [...(db.collections?.values() || [])];
  const tables: SqlTable[] = [];
  const functions: SqlPlan['functions'] = [];
  const guards: Array<() => void> = [];
  const bind: unknown[] = [];
  const parameter = (value: unknown) => {
    bind.push(value);
    return `$${bind.length}`;
  };
  const defaultSchema =
    dialect === 'sqlite' ? 'main' : dialect === 'postgres' ? db.options?.schema || 'public' : db.options?.database;

  function relation(ref: any, ctes: Set<string>, write = false) {
    keys(ref, ['db', 'schema', 'table', 'as', 'join', 'on', 'expr', 'parentheses']);
    if (ref.expr) {
      if (write) sqlBoundaryError('a write target must be a base table');
      return `(${select(ref.expr.ast || ref.expr, ctes)})${ref.as ? ` AS ${quote(ref.as)}` : ''}`;
    }
    if (typeof ref.table !== 'string') sqlBoundaryError('table functions are unsupported');
    const requestedSchema = ref.schema || ref.db;
    if (!requestedSchema && ctes.has(ref.table)) {
      if (write) sqlBoundaryError('writable CTEs are unsupported');
      return `${quote(ref.table)}${ref.as ? ` AS ${quote(ref.as)}` : ''}`;
    }
    const candidates = collections.filter((collection) => {
      const physical = collection.model?.getTableName?.() ?? collection.model?.tableName;
      const name = typeof physical === 'string' ? physical : physical?.tableName;
      const schema = typeof physical === 'object' ? physical.schema || defaultSchema : defaultSchema;
      return name === ref.table && (!requestedSchema || requestedSchema === schema);
    });
    if (candidates.length !== 1) sqlBoundaryError(`unconfigured or ambiguous table ${ref.table}`);
    const collection = candidates[0];
    const physical = collection.model.getTableName();
    const name = typeof physical === 'string' ? physical : physical.tableName;
    const schema = (typeof physical === 'object' && physical.schema) || defaultSchema;
    const tenancy = collection.options?.tenancy;
    if (TENANT_MODES.has(tenancy)) sqlBoundaryError(`cannot access tenant-aware collection ${collection.name}`);
    if (tenancy != null && tenancy !== 'shared') sqlBoundaryError('unknown collection tenancy');
    if (!schema) sqlBoundaryError('physical schema is unavailable');
    const quoted = `${quote(schema)}.${quote(name)}`;
    tables.push({ collection, schema, name, quoted, write });
    guards.push(() => {
      const current = collection.model?.getTableName();
      const currentName = typeof current === 'string' ? current : current?.tableName;
      const currentSchema = (typeof current === 'object' && current?.schema) || defaultSchema;
      if (
        db.collections?.get(collection.name) !== collection ||
        collection.options?.tenancy !== tenancy ||
        currentName !== name ||
        currentSchema !== schema
      )
        sqlBoundaryError('collection metadata changed during verification');
    });
    const physicalRef = dialect === 'postgres' && !write ? `ONLY ${quoted}` : quoted;
    return `${physicalRef}${ref.as ? ` AS ${quote(ref.as)}` : ''}`;
  }

  function expression(expr: any, ctes: Set<string>): string {
    if (!expr || typeof expr !== 'object') sqlBoundaryError('unsupported expression');
    if (expr.ast) return `(${select(expr.ast, ctes)})`;
    if (expr.type === 'select') return `(${select(expr, ctes)})`;
    switch (expr.type) {
      case 'column_ref':
        keys(expr, ['type', 'table', 'column', 'parentheses']);
        return `${expr.table ? `${quote(expr.table)}.` : ''}${expr.column === '*' ? '*' : quote(expr.column)}`;
      case 'number':
        keys(expr, ['type', 'value', 'parentheses']);
        if (typeof expr.value !== 'number' || !Number.isFinite(expr.value))
          sqlBoundaryError('unsupported numeric literal');
        return parameter(expr.value);
      case 'string':
      case 'single_quote_string':
        keys(expr, ['type', 'value', 'parentheses']);
        if (!literals.has(expr.value)) sqlBoundaryError('unsupported string literal');
        return parameter(literals.get(expr.value));
      case 'null':
        return 'NULL';
      case 'bool':
        return expr.value ? 'TRUE' : 'FALSE';
      case 'binary_expr': {
        keys(expr, ['type', 'operator', 'left', 'right', 'parentheses']);
        const op = expr.operator.toUpperCase();
        if (!BINARY_OPERATORS.has(op)) sqlBoundaryError('unsupported operator');
        // SQLite resolves LIKE through a per-connection function too.
        if (op === 'LIKE' || op === 'NOT LIKE') functions.push({ name: 'like', arity: 2 });
        const left = expression(expr.left, ctes);
        if (op.endsWith('BETWEEN')) {
          if (expr.right?.type !== 'expr_list' || expr.right.value.length !== 2) sqlBoundaryError('invalid BETWEEN');
          return `(${left} ${op} ${expr.right.value.map((v) => expression(v, ctes)).join(' AND ')})`;
        }
        return `(${left} ${op} ${expression(expr.right, ctes)})`;
      }
      case 'unary_expr':
        keys(expr, ['type', 'operator', 'expr', 'parentheses']);
        if (!['NOT', '+', '-', 'EXISTS', 'NOT EXISTS'].includes(expr.operator.toUpperCase()))
          sqlBoundaryError('unsupported unary operator');
        return `(${expr.operator} ${expression(expr.expr, ctes)})`;
      case 'expr_list':
        keys(expr, ['type', 'value', 'parentheses']);
        return `(${expr.value.map((v) => expression(v, ctes)).join(', ')})`;
      case 'aggr_func':
      case 'function': {
        keys(expr, ['type', 'name', 'args', 'over', 'parentheses']);
        if (expr.over || typeof expr.name !== 'string' || !FUNCTIONS.has(expr.name.toUpperCase()))
          sqlBoundaryError('unverified function');
        const name = expr.name.toUpperCase();
        keys(expr.args, ['type', 'value', 'expr', 'distinct', 'orderby', 'parentheses', 'separator']);
        if (expr.args.orderby || expr.args.separator) sqlBoundaryError('unsupported function clause');
        const args = expr.args.expr ? [expr.args.expr] : expr.args.value;
        if (!Array.isArray(args)) sqlBoundaryError('unsupported function arguments');
        const countStar =
          name === 'COUNT' &&
          args.length === 1 &&
          (args[0].type === 'star' || (args[0].type === 'column_ref' && args[0].column === '*'));
        if (countStar && expr.args.distinct) sqlBoundaryError('COUNT(DISTINCT *) is unsupported');
        functions.push({ name: name.toLowerCase(), arity: countStar ? 0 : args.length });
        const prefix = dialect === 'postgres' && !['COALESCE', 'NULLIF'].includes(name) ? 'pg_catalog.' : '';
        return `${prefix}${name}(${expr.args.distinct ? 'DISTINCT ' : ''}${countStar ? '*' : args.map((v) => expression(v, ctes)).join(', ')})`;
      }
      default:
        sqlBoundaryError(`unsupported expression ${expr.type}`);
    }
  }

  function select(node: any, inheritedCtes = new Set<string>()): string {
    keys(node, [
      'with',
      'type',
      'options',
      'distinct',
      'columns',
      'into',
      'from',
      'where',
      'groupby',
      'having',
      'orderby',
      'limit',
      'window',
      'parentheses',
    ]);
    if (node.type !== 'select' || node.options || node.window || node.into?.position)
      sqlBoundaryError('only ordinary SELECT is supported here');
    const ctes = new Set(inheritedCtes);
    const withSql: string[] = [];
    for (const entry of node.with || []) {
      keys(entry, ['name', 'stmt', 'columns']);
      const name = typeof entry.name === 'string' ? entry.name : entry.name?.value;
      const statement = select(entry.stmt.ast || entry.stmt, ctes);
      withSql.push(
        `${quote(name)}${entry.columns ? ` (${entry.columns.map(quote).join(', ')})` : ''} AS (${statement})`,
      );
      ctes.add(name);
    }
    const distinct = typeof node.distinct === 'string' ? node.distinct : node.distinct?.type;
    if (distinct && distinct !== 'DISTINCT') sqlBoundaryError('unsupported DISTINCT');
    const projection = projections[projectionIndex++] || [];
    function outputName(expr: any, original: string): string | undefined {
      if (expr.type === 'column_ref') return undefined;
      if (dialect === 'postgres') {
        if (expr.type === 'function' || expr.type === 'aggr_func') return expr.name.toLowerCase();
        return '?column?';
      }
      if ((dialect === 'mysql' || dialect === 'mariadb') && ['string', 'single_quote_string'].includes(expr.type)) {
        return literals.get(expr.value);
      }
      return original;
    }
    const columns =
      node.columns === '*'
        ? '*'
        : node.columns
            .map((column, index) => {
              keys(column, ['type', 'expr', 'as']);
              const value = expression(column.expr, ctes);
              const alias = column.as ?? outputName(column.expr, projection[index]);
              return value + (alias ? ' AS ' + quote(alias) : '');
            })
            .join(', ');
    let result = `${withSql.length ? `WITH ${withSql.join(', ')} ` : ''}SELECT ${distinct ? 'DISTINCT ' : ''}${columns}`;
    if (node.from?.length) {
      result += ' FROM ';
      result += node.from
        .map((ref, index) => {
          if (ref.join && !['INNER JOIN', 'LEFT JOIN', 'RIGHT JOIN', 'FULL JOIN', 'CROSS JOIN'].includes(ref.join))
            sqlBoundaryError('unsupported join');
          return `${index ? (ref.join ? ` ${ref.join} ` : ', ') : ''}${relation(ref, ctes)}${ref.on ? ` ON ${expression(ref.on, ctes)}` : ''}`;
        })
        .join('');
    }
    if (node.where) result += ` WHERE ${expression(node.where, ctes)}`;
    function groupOrOrder(expr: any) {
      const ordinal =
        expr.type === 'number'
          ? expr.value
          : expr.type === 'column_ref' && !expr.table
            ? ordinals.get(expr.column)
            : undefined;
      if (ordinal !== undefined) {
        const hasStar = node.columns === '*' || node.columns.some((column) => column.expr?.column === '*');
        if (!Number.isSafeInteger(ordinal) || ordinal < 1 || (!hasStar && ordinal > node.columns.length)) {
          sqlBoundaryError('projection ordinal is out of range');
        }
        return String(ordinal);
      }
      return expression(expr, ctes);
    }
    if (node.groupby) result += ' GROUP BY ' + node.groupby.map(groupOrOrder).join(', ');
    if (node.having) result += ` HAVING ${expression(node.having, ctes)}`;
    if (node.orderby)
      result += ` ORDER BY ${node.orderby
        .map((v) => {
          keys(v, ['expr', 'type']);
          if (v.type && !['ASC', 'DESC'].includes(v.type)) sqlBoundaryError('unsupported ordering');
          return `${groupOrOrder(v.expr)} ${v.type || 'ASC'}`;
        })
        .join(', ')}`;
    const limit = Array.isArray(node.limit) ? node.limit : node.limit?.value;
    if (limit?.length) {
      if (limit.some((v) => v.type !== 'number' || !Number.isSafeInteger(v.value) || v.value < 0))
        sqlBoundaryError('unsupported limit');
      if (limit.length === 1) result += ` LIMIT ${parameter(limit[0].value)}`;
      else if (limit.length === 2) {
        const offsetFirst = Array.isArray(node.limit) || node.limit.seperator === ',';
        result += ` LIMIT ${parameter(limit[offsetFirst ? 1 : 0].value)} OFFSET ${parameter(limit[offsetFirst ? 0 : 1].value)}`;
      } else sqlBoundaryError('unsupported limit');
    }
    return result;
  }

  const ctes = new Set<string>();
  let compiled: string;
  if (ast?.type === 'select') compiled = select(ast);
  else if (['insert', 'update', 'delete'].includes(ast?.type)) {
    keys(ast, [
      'type',
      'db',
      'table',
      'tables',
      'from',
      'columns',
      'values',
      'set',
      'where',
      'with',
      'partition',
      'conflict',
      'returning',
    ]);
    if (ast.with || ast.partition || ast.conflict || ast.returning) sqlBoundaryError('unsupported write clause');
    const refs =
      ast.type === 'delete' ? ast.from : Array.isArray(ast.table) ? ast.table : [{ db: ast.db, table: ast.table }];
    if (refs?.length !== 1 || refs[0].as || refs[0].join) sqlBoundaryError('only a single write target is supported');
    const target = relation(refs[0], ctes, true);
    if (ast.type === 'insert') {
      if (!Array.isArray(ast.columns) || !Array.isArray(ast.values))
        sqlBoundaryError('INSERT requires explicit columns and VALUES');
      compiled = `INSERT INTO ${target} (${ast.columns.map(quote).join(', ')}) VALUES ${ast.values.map((v) => expression(v, ctes)).join(', ')}`;
    } else if (ast.type === 'update') {
      if (ast.from) sqlBoundaryError('UPDATE FROM is unsupported');
      compiled = `UPDATE ${dialect === 'postgres' ? 'ONLY ' : ''}${target} SET ${ast.set
        .map((v) => {
          keys(v, ['column', 'value', 'table']);
          if (v.table) sqlBoundaryError('qualified update columns are unsupported');
          return `${quote(v.column)} = ${expression(v.value, ctes)}`;
        })
        .join(', ')}`;
    } else compiled = `DELETE FROM ${dialect === 'postgres' ? 'ONLY ' : ''}${target}`;
    if (ast.where) compiled += ` WHERE ${expression(ast.where, ctes)}`;
  } else sqlBoundaryError('DDL, procedures, dynamic SQL and session commands are unsupported');
  return { sql: compiled, bind, tables, functions, assertCurrent: () => guards.forEach((guard) => guard()) };
}
