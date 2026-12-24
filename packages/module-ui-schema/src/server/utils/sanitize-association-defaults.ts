import lodash from 'lodash';

const schemaMaps = ['properties', 'patternProperties', 'definitions', '$defs', 'dependentSchemas'];
const schemaValues = [
  'items',
  'additionalItems',
  'additionalProperties',
  'allOf',
  'anyOf',
  'oneOf',
  'if',
  'then',
  'else',
  'not',
];

function getAssociationTarget(manager: any, collectionField: unknown) {
  if (typeof collectionField !== 'string') return;

  const [collectionName, ...path] = collectionField.split('.');
  if (!path.length) return;
  let collection = manager?.getCollection?.(collectionName);
  for (let index = 0; index < path.length; index++) {
    const field = collection?.getField(path[index]);
    const target = field?.target ?? field?.options?.target;
    if (!target) return;
    collection = manager?.getCollection?.(target);
    if (index === path.length - 1) {
      return {
        key: field.targetKey || field.options?.targetKey || collection?.model?.primaryKeyAttribute || 'id',
        collection,
        manager,
      };
    }
  }
}

function toAssociationIdentity(
  value: any,
  target: ReturnType<typeof getAssociationTarget>,
  objectValue: boolean,
  inline = false,
): any {
  if (Array.isArray(value)) {
    return value
      .map((item) => toAssociationIdentity(item, target, objectValue, inline))
      .filter((item) => item !== undefined);
  }
  if (value == null || typeof value !== 'object') return value;

  const identity = value[target.key];
  // Keep the association widget's value shape, but never serialize labels or nested records.
  // 保留关联组件的值形态，但不下发标签或嵌套业务记录。
  if (typeof identity === 'string' || typeof identity === 'number')
    return objectValue ? { [target.key]: identity } : identity;
  if (!inline) return undefined;
  // Unsaved inline rows are creation templates, not fetched record caches. Keep their scalar defaults.
  // 未保存的内嵌行属于新建模板，保留标量默认值，仅清理其中的已有记录引用。
  for (const name of Object.keys(value)) {
    const field = target.collection?.getField(name);
    const targetName = field?.target ?? field?.options?.target;
    if (!targetName) continue;
    const collection = target.manager.getCollection(targetName);
    const child = {
      key: field.targetKey || field.options?.targetKey || collection?.model?.primaryKeyAttribute || 'id',
      collection,
      manager: target.manager,
    };
    const sanitized = toAssociationIdentity(value[name], child, true, true);
    if (sanitized === undefined) delete value[name];
    else value[name] = sanitized;
  }
  return value;
}

/** Removes serialized record fields from association defaults before a schema is returned to a client. */
export function sanitizeAssociationDefaults<T>(
  schema: T,
  db: any,
  resolveDataSource?: (key: string) => any,
  initialDataSource = 'main',
  collectDisplayDefault?: (input: {
    owner: any;
    key: string;
    source: string;
    collection: any;
    targetKey: string;
    inline: boolean;
  }) => void,
): T {
  if (!schema || typeof schema !== 'object') return schema;
  const result = lodash.cloneDeep(schema);

  const visit = (
    node: any,
    dataSource = 'main',
    inheritedTarget?: ReturnType<typeof getAssociationTarget>,
    inheritedObjectValue = true,
    inheritedInline = false,
    inheritedMode?: string,
  ) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach((child) =>
        visit(child, dataSource, inheritedTarget, inheritedObjectValue, inheritedInline, inheritedMode),
      );
      return;
    }

    const componentProps = node['x-component-props'];
    const objectValue = componentProps?.objectValue ?? inheritedObjectValue;
    const mode = componentProps?.mode ?? inheritedMode;
    const inline = ['Nester', 'SubTable', 'PopoverNester', 'DrawerSubTable'].includes(mode) || inheritedInline;
    dataSource = node['x-decorator-props']?.dataSource || componentProps?.dataSource || dataSource;
    // External sources must never fall back to a same-named main-source collection.
    const manager = dataSource === 'main' ? db : resolveDataSource?.(dataSource);
    const target = Object.hasOwn(node, 'x-collection-field')
      ? getAssociationTarget(manager, node['x-collection-field'])
      : inheritedTarget;
    if (target) {
      const sanitize = (owner: any, key: string) => {
        if (!owner || !Object.hasOwn(owner, key)) return;
        const identity = toAssociationIdentity(owner[key], target, objectValue !== false, inline);
        if (identity === undefined) delete owner[key];
        else owner[key] = identity;
        if (identity !== undefined && mode && !['Select', 'CustomTitle'].includes(mode)) {
          collectDisplayDefault?.({
            owner,
            key,
            source: dataSource,
            collection: target.collection,
            targetKey: target.key,
            inline,
          });
        }
      };
      sanitize(node, 'default');
      sanitize(componentProps, 'defaultValue');
    }

    for (const key of schemaMaps) {
      const children = node[key];
      if (children && typeof children === 'object' && !Array.isArray(children)) {
        Object.values(children).forEach((child) => visit(child, dataSource));
      }
    }
    for (const key of schemaValues) {
      const composition = ['allOf', 'anyOf', 'oneOf', 'if', 'then', 'else', 'not'].includes(key);
      visit(
        node[key],
        dataSource,
        composition ? target : undefined,
        composition ? objectValue : true,
        composition && inline,
        composition ? mode : undefined,
      );
    }
  };

  visit(result, initialDataSource);
  return result;
}

/** Non-select association widgets consume record objects directly; hydrate them through authorized reads. */
export async function resolveAssociationDisplayDefaults(
  defaults: Array<{ owner: any; key: string; source: string; collection: any; targetKey: string; inline: boolean }>,
  read: (source: string, collection: string, key: string, value: string | number) => Promise<any>,
) {
  const requests = new Map<string, Promise<any>>();
  const readRecord = async (value: string | number, source: string, collection: any, key: string) => {
    if (!collection) return undefined;
    const requestKey = JSON.stringify([source, collection.name, key, value]);
    if (!requests.has(requestKey)) requests.set(requestKey, read(source, collection.name, key, value));
    return lodash.cloneDeep(await requests.get(requestKey));
  };
  const resolve = async (value: any, source: string, collection: any, key: string, inline: boolean): Promise<any> => {
    if (Array.isArray(value)) {
      return (await Promise.all(value.map((item) => resolve(item, source, collection, key, inline)))).filter(
        (item) => item !== undefined,
      );
    }
    // Runtime expressions are evaluated by the client, after loading the schema.
    // 运行时表达式由客户端加载 Schema 后解析，不能当作已有记录的标识查询。
    if (typeof value === 'string' && /^\s*\{\{[\s\S]*\}\}\s*$/.test(value)) return value;
    if (typeof value === 'string' || typeof value === 'number') return readRecord(value, source, collection, key);
    if (value == null || typeof value !== 'object') return value;
    const identity = value[key];
    if (typeof identity === 'string' || typeof identity === 'number') {
      return readRecord(identity, source, collection, key);
    }
    if (!inline) return undefined;
    for (const name of Object.keys(value)) {
      const field = collection?.getField(name);
      const targetName = field?.target ?? field?.options?.target;
      if (!targetName) continue;
      const target = collection.db?.getCollection(targetName);
      const resolved = await resolve(
        value[name],
        source,
        target,
        field.targetKey || field.options?.targetKey || target?.model?.primaryKeyAttribute || 'id',
        true,
      );
      if (resolved === undefined) delete value[name];
      else value[name] = resolved;
    }
    return value;
  };
  for (const item of defaults) {
    const value = await resolve(item.owner[item.key], item.source, item.collection, item.targetKey, item.inline);
    if (value === undefined) delete item.owner[item.key];
    else item.owner[item.key] = value;
  }
}
