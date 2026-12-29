import { FilterParser } from '@tego/server';

import { translateTenantError } from '../locale';
import { applyTenantAssociationFilters, applyTenantFilterToContext } from './tenant-filter';

/** Adapt registered collection filters and native includes without publishing ORM capabilities. */
export function createWorkflowScriptQueries(
  db: any,
  context: any,
  assertCurrent: () => void,
  assertActor: (db: any, collection: any) => Promise<void>,
) {
  const collections = new WeakMap<object, any>();
  const parsers = new WeakMap<object, { collection: any; filter: unknown }>();
  const deny = (): never => {
    throw new Error(translateTenantError(context, 'recordUnavailable'));
  };
  const plain = (value: unknown): value is Record<string, any> => {
    if (!value || typeof value !== 'object') return false;
    const prototype = Object.getPrototypeOf(value);
    if (prototype === null) return true;
    const constructor = Object.getOwnPropertyDescriptor(prototype, 'constructor')?.value;
    return (
      Object.getPrototypeOf(prototype) === null &&
      typeof constructor === 'function' &&
      Function.prototype.toString.call(constructor) === Function.prototype.toString.call(Object)
    );
  };
  const copy = (value: any, depth = 0): any => {
    if (depth > 32) deny();
    if (value === null || value === undefined || ['string', 'number', 'boolean'].includes(typeof value)) return value;
    if (value instanceof Date) return new Date(value.getTime());
    if (Array.isArray(value)) return value.map((item) => copy(item, depth + 1));
    if (!plain(value)) deny();
    const result = Object.create(null);
    for (const key of Reflect.ownKeys(value)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !Object.hasOwn(descriptor, 'value')) deny();
      Object.defineProperty(result, key, {
        enumerable: true,
        configurable: true,
        writable: true,
        value: copy(descriptor.value, depth + 1),
      });
    }
    return result;
  };
  const checkCollection = (collection: any) => {
    assertCurrent();
    if (db.getCollection(collection.name) !== collection) deny();
  };

  class ScriptFilterParser {
    constructor(filter: unknown, options: { collection: object }) {
      const collection = collections.get(options?.collection);
      if (!collection) deny();
      checkCollection(collection);
      parsers.set(this, { collection, filter: copy(filter) });
    }

    toSequelizeParams() {
      const snapshot = parsers.get(this);
      if (!snapshot) deny();
      checkCollection(snapshot.collection);
      const parsed = new FilterParser(copy(snapshot.filter), {
        collection: snapshot.collection,
        app: { ctx: context },
      }).toSequelizeParams();
      checkCollection(snapshot.collection);
      return copy(parsed);
    }
  }

  const fields = (collection: any) =>
    new Map(
      [...collection.getFields()].map((field: any) => [
        field.name,
        Object.freeze({
          type: field.type || field.options?.type,
          target: typeof field.options?.target === 'string' ? field.options.target : undefined,
        }),
      ]),
    );

  const prepareIncludes = async (collection: any, input: unknown) => {
    if (input === undefined) return undefined;
    const snapshot = copy(input);
    const appends: string[] = [];
    const guards: Array<() => void> = [];
    let count = 0;
    const visit = async (source: any, value: unknown, prefix = '', depth = 0): Promise<any[]> => {
      if (depth > 8 || !Array.isArray(value)) deny();
      const result: any[] = [];
      for (const item of value as any[]) {
        if (++count > 100) deny();
        if (
          !plain(item) ||
          Object.keys(item).some(
            (key) =>
              !['association', 'attributes', 'where', 'required', 'include', 'through', 'fromFilter'].includes(key),
          ) ||
          typeof item.association !== 'string'
        )
          deny();
        const association = source.model.associations[item.association];
        const target = association && db.modelCollection.get(association.target);
        if (!target) deny();
        const sourceModel = source.model;
        const targetModel = target.model;
        const guard = () => {
          checkCollection(source);
          checkCollection(target);
          if (
            source.model !== sourceModel ||
            target.model !== targetModel ||
            source.model.associations[item.association] !== association
          )
            deny();
        };
        guards.push(guard);
        guard();
        await assertActor(db, target);
        guard();
        const include = copy(item);
        if (
          include.attributes !== undefined &&
          (!Array.isArray(include.attributes) ||
            include.attributes.some(
              (field: unknown) => typeof field !== 'string' || !target.model.rawAttributes[field],
            ))
        )
          deny();
        if (include.required !== undefined && typeof include.required !== 'boolean') deny();
        if (include.fromFilter !== undefined && typeof include.fromFilter !== 'boolean') deny();
        const path = prefix ? `${prefix}.${include.association}` : include.association;
        appends.push(path);
        if (include.include !== undefined) include.include = await visit(target, include.include, path, depth + 1);
        if (include.through !== undefined) {
          if (
            association.associationType !== 'BelongsToMany' ||
            !plain(include.through) ||
            Object.keys(include.through).some((key) => key !== 'attributes') ||
            !Array.isArray(include.through.attributes) ||
            include.through.attributes.length
          )
            deny();
        }
        const through = association.through?.model && db.modelCollection.get(association.through.model);
        if (through) {
          await assertActor(db, through);
          const scoped: Record<string, any> = applyTenantFilterToContext(context, through, 'list', {});
          if (scoped.filter) {
            const { where } = through.repository.buildQueryOptions(scoped);
            include.through = { ...include.through, where };
          }
        }
        result.push(include);
      }
      return result;
    };
    const include = await visit(collection, snapshot);
    const scoped = applyTenantAssociationFilters({ include, appends }, collection, context.state, context);
    guards.forEach((guard) => guard());
    return { include: scoped.include, assertCurrent: () => guards.forEach((guard) => guard()) };
  };

  return {
    fields,
    prepareIncludes,
    registerCollection(facade: object, collection: any) {
      collections.set(facade, collection);
      return facade;
    },
    resolveModule(name: string, exports: Record<string, unknown>) {
      return ['@tego/server', '@tachybase/server', '@tachybase/database'].includes(name)
        ? Object.freeze({ ...exports, FilterParser: ScriptFilterParser })
        : exports;
    },
  };
}
