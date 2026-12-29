/**
 * Adapt workflow value templates to Sequelize replacements without parsing or
 * regenerating the author's SQL. Quoted templates replace the entire literal;
 * values never get interpolated back into SQL quotes or executable fragments.
 */
export function prepareSqlTemplate(sql: string, dialect: string, resolve: (template: string) => unknown) {
  if (!sql.includes('{{')) return { sql, replacements: undefined };
  let prefix = '__workflow_sql_';
  while (sql.includes(prefix)) prefix = `_${prefix}`;
  const replacements: Record<string, unknown> = {};
  const backslashEscapes = dialect === 'mysql' || dialect === 'mariadb';
  let output = '';
  let tablePosition = false;
  let previousWord = '';
  const tablePositions: boolean[] = [];

  function valueReplacement(value: unknown): string {
    function normalize(item: unknown): unknown {
      if (item == null) return null;
      if (Array.isArray(item)) return item.map(normalize);
      if (item instanceof Date || ['string', 'boolean', 'bigint'].includes(typeof item)) return item;
      if (typeof item === 'number' && Number.isFinite(item)) return item;
      throw new Error('SQL template parameters must be data values, not SQL expressions or objects');
    }
    const name = `${prefix}${Object.keys(replacements).length}`;
    replacements[name] = normalize(value);
    return ` :${name} `;
  }

  function templateEnd(start: number) {
    const end = sql.indexOf('}}', start + 2);
    if (end < 0) throw new Error('Unterminated SQL workflow template');
    return end + 2;
  }

  for (let i = 0; i < sql.length; ) {
    const start = i;
    const char = sql[i];
    if (
      (sql.startsWith('--', i) && (!backslashEscapes || /\s/.test(sql[i + 2] || ' '))) ||
      (backslashEscapes && char === '#')
    ) {
      const end = sql.indexOf('\n', i);
      i = end < 0 ? sql.length : end + 1;
    } else if (sql.startsWith('/*', i)) {
      let depth = 1;
      i += 2;
      while (i < sql.length && depth) {
        if (dialect === 'postgres' && sql.startsWith('/*', i)) {
          depth += 1;
          i += 2;
        } else if (sql.startsWith('*/', i)) {
          depth -= 1;
          i += 2;
        } else i += 1;
      }
    } else if (dialect === 'postgres' && char === '$' && !/[\w$]/.test(sql[i - 1] || '')) {
      const tag = sql.slice(i).match(/^\$(?:[a-z_][\w]*)?\$/i)?.[0];
      if (!tag) {
        output += char;
        i += 1;
        continue;
      }
      const end = sql.indexOf(tag, i + tag.length);
      i = end < 0 ? sql.length : end + tag.length;
      if (sql.slice(start, i).includes('{{')) {
        throw new Error('SQL templates cannot supply executable dollar-quoted bodies');
      }
    } else if (char === "'" || char === '"' || char === '`' || (dialect === 'sqlite' && char === '[')) {
      const closing = char === '[' ? ']' : char;
      const escapedString = backslashEscapes || (char === "'" && /\bE$/i.test(sql.slice(0, i)));
      i += 1;
      while (i < sql.length) {
        if (sql.startsWith('{{', i)) i = templateEnd(i);
        else if (sql[i] === '\\' && escapedString) i += 2;
        else if (sql[i] === closing && sql[i + 1] === closing) i += 2;
        else if (sql[i++] === closing) break;
      }
      const literal = sql.slice(start, i);
      if (literal.includes('{{')) {
        if (char !== "'" || tablePosition || previousWord === 'AS') {
          throw new Error('SQL templates cannot supply identifiers');
        }
        if (/[\w&]$/.test(sql.slice(0, start))) {
          throw new Error('SQL templates require an ordinary string literal without an encoding prefix');
        }
        let text = literal.slice(1, -1).replace(/''/g, "'");
        if (backslashEscapes) {
          const escapes = { '0': '\0', b: '\b', n: '\n', r: '\r', t: '\t', Z: '\x1a' };
          text = text.replace(/\\([\s\S])/g, (_match, escaped) => escapes[escaped] ?? escaped);
        }
        const value = resolve(text);
        output += valueReplacement(value instanceof Date ? value.toISOString() : value == null ? '' : String(value));
        continue;
      }
    } else if (sql.startsWith('{{', i)) {
      i = templateEnd(i);
      if (tablePosition || previousWord === 'AS') throw new Error('SQL templates cannot supply identifiers');
      if (/[\w$'"`]/.test(sql[start - 1] || '') || /[\w$'"`]/.test(sql[i] || '')) {
        throw new Error('SQL templates must supply complete data values');
      }
      output += valueReplacement(resolve(sql.slice(start, i)));
      continue;
    } else if (/[a-z_]/i.test(char)) {
      const word = sql.slice(i).match(/^[\w$]+/)![0];
      previousWord = word.toUpperCase();
      if (
        /^(FROM|JOIN|UPDATE|INTO|TABLE|VIEW|SCHEMA|DATABASE|INDEX|TRIGGER|FUNCTION|PROCEDURE|USE|COPY|TRUNCATE)$/.test(
          previousWord,
        )
      ) {
        tablePosition = true;
      } else if (
        /^(SELECT|WHERE|ON|SET|VALUES|RETURNING|GROUP|ORDER|HAVING|WINDOW|LIMIT|OFFSET|UNION|INTERSECT|EXCEPT)$/.test(
          previousWord,
        )
      )
        tablePosition = false;
      i += word.length;
    } else {
      if (char === '(') {
        tablePositions.push(tablePosition);
        // Parenthesized relations remain identifier positions. Named table
        // functions receive ordinary value arguments inside their parentheses.
        if (previousWord && !/^(FROM|JOIN|ONLY|LATERAL)$/.test(previousWord)) tablePosition = false;
        previousWord = '';
      } else if (char === ')') {
        tablePosition = tablePositions.pop() ?? false;
        previousWord = '';
      } else if (char === ';') {
        tablePosition = false;
        previousWord = '';
      }
      i += 1;
    }
    output += sql.slice(start, i);
  }

  return { sql: output, replacements: Object.keys(replacements).length ? replacements : undefined };
}
