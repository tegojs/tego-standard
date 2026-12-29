import { Application, CollectionsGraph, Repository } from '@tego/server';

import lodash from 'lodash';

import { CollectionModel } from '../models/collection';
import type { FieldModel } from '../models/field';

interface LoadOptions {
  filter?: any;
  skipExist?: boolean;
}

/**
 * Provides the collection repository helper for this module.
 */
export class CollectionRepository extends Repository {
  private app: Application;

  setApp(app) {
    this.app = app;
  }

  async load(options: LoadOptions = {}) {
    const { filter, skipExist } = options;
    const instances = (await this.find({ filter, appends: ['fields'] })) as CollectionModel[];

    const graphlib = CollectionsGraph.graphlib();

    const graph = new graphlib.Graph();

    const nameMap: {
      [key: string]: CollectionModel;
    } = {};

    const viewCollections = [];
    const viewSourceFields = new Map<string, FieldModel>();
    const db2cmCollectionFields = new Map<string, Array<string>>();

    const customCollections = [];

    // set all graph nodes
    for (const instance of instances) {
      graph.setNode(instance.get('name'));
      customCollections.push(instance.get('name'));
      if (instance.get('view') || instance.get('sql')) {
        viewCollections.push(instance.get('name'));
        for (const field of instance.get('fields') || []) {
          if (field.get('source')) {
            const collectionName = instance.get('name');
            const fieldName = field.get('name');
            viewSourceFields.set(`${collectionName}.${fieldName}`, field);
          }
        }
      }
    }

    // set graph edges by inherits
    for (const instance of instances) {
      const collectionName = instance.get('name');

      nameMap[collectionName] = instance;

      if (instance.get('inherits')) {
        for (const parent of instance.get('inherits')) {
          graph.setEdge(parent, collectionName);
        }
      }
    }

    if (graph.nodeCount() === 0) return;

    // check if graph is acyclic, throw error if not
    if (!graphlib.alg.isAcyclic(graph)) {
      const cycles = graphlib.alg.findCycles(graph);
      throw new Error(`Cyclic dependencies: ${cycles.map((cycle) => cycle.join(' -> ')).join(', ')}`);
    }

    // sort graph nodes
    const sortedNames = graphlib.alg.topsort(graph);

    const lazyCollectionFields = new Map<string, Array<string>>();

    for (const instanceName of sortedNames) {
      if (!nameMap[instanceName]) continue;

      // skip load collection field
      // can be a true value or an array of field names
      const skipField = (() => {
        // skip load collection field if collection is view
        if (viewCollections.includes(instanceName)) {
          return true;
        }

        const collectionSource = nameMap[instanceName].get('from') ?? nameMap[instanceName].get('options')?.from;
        if (collectionSource === 'db2cm' && this.database.hasCollection(instanceName)) {
          const collection = this.database.getCollection(instanceName);
          const missingFields = (nameMap[instanceName].get('fields') || [])
            .filter((field) => !collection.hasField(field.get('name')))
            .map((field) => field.get('name'));

          if (missingFields.length) {
            db2cmCollectionFields.set(instanceName, missingFields);
          }
          return true;
        }

        const fields = nameMap[instanceName].get('fields');

        return fields
          .filter((field) => field['type'] === 'belongsTo' || field['type'] === 'belongsToMany')
          .map((field) => field.get('name'));
      })();

      if (lodash.isArray(skipField) && skipField.length) {
        lazyCollectionFields.set(instanceName, skipField);
      }

      process.env.DEBUG_LOAD_COLLECTION &&
        this.database.logger.debug(`load collection`, {
          instanceName,
          submodule: 'CollectionRepository',
          method: 'load',
        });
      this.app?.setMaintainingMessage(`load ${instanceName} collection`);

      await nameMap[instanceName].load({ skipField });
    }

    // Defer only sources that depend on fields skipped in the first pass, including view chains.
    const deferredFields = new Set<string>();
    const deferredViewFields: FieldModel[] = [];
    for (const [collectionName, fields] of [...lazyCollectionFields, ...db2cmCollectionFields]) {
      for (const fieldName of fields) {
        deferredFields.add(`${collectionName}.${fieldName}`);
      }
    }
    let addedSource: boolean;
    do {
      addedSource = false;
      for (const [fieldPath, field] of viewSourceFields) {
        const source = field.get('source');
        if (!deferredFields.has(fieldPath) && deferredFields.has(source)) {
          deferredFields.add(fieldPath);
          deferredViewFields.push(field);
          addedSource = true;
        }
      }
    } while (addedSource);

    // Keep unrelated view fields available at the original stage, including through columns.
    for (const viewCollectionName of viewCollections) {
      process.env.DEBUG_LOAD_COLLECTION_FIELDS &&
        this.database.logger.debug(`load collection fields`, {
          submodule: 'CollectionRepository',
          method: 'load',
          viewCollectionName,
        });
      this.app?.setMaintainingMessage(`load ${viewCollectionName} collection fields`);
      const skipField = (nameMap[viewCollectionName].get('fields') || [])
        .filter((field) => deferredFields.has(`${viewCollectionName}.${field.get('name')}`))
        .map((field) => field.get('name'));
      await nameMap[viewCollectionName].loadFields({ skipField });
    }

    for (const [collectionName, includeFields] of db2cmCollectionFields) {
      process.env.DEBUG_LOAD_COLLECTION_FIELDS &&
        this.database.logger.debug(`load collection fields`, {
          submodule: 'CollectionRepository',
          method: 'load',
          collectionName,
          includeFields,
        });
      this.app?.setMaintainingMessage(`load ${collectionName} collection fields`);
      await nameMap[collectionName].loadFields({ includeFields });
    }

    // load lazy collection field
    for (const [collectionName, skipField] of lazyCollectionFields) {
      process.env.DEBUG_LOAD_COLLECTION_FIELDS &&
        this.database.logger.debug(`load collection fields`, {
          submodule: 'CollectionRepository',
          method: 'load',
          collectionName,
        });
      this.app?.setMaintainingMessage(`load ${collectionName} collection fields`);
      await nameMap[collectionName].loadFields({ includeFields: skipField });
    }

    for (const field of deferredViewFields) {
      this.app?.setMaintainingMessage(`load ${field.get('collectionName')} collection fields`);
      await field.load();
    }

    return customCollections;
  }

  async db2cm(collectionName: string) {
    const collection = this.database.getCollection(collectionName);

    // skip if collection already exists
    if (await this.findOne({ filter: { name: collectionName } })) {
      return;
    }

    const options = collection.options;
    const fields = [];
    for (const [name, field] of collection.fields) {
      fields.push({
        name,
        ...field.options,
      });
    }

    await this.create({
      values: {
        ...options,
        fields,
        from: 'db2cm',
      },
    });
  }
}
