import { Database, uid } from '@tego/server';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { CollectionRepository } from '../../repositories/collection-repository';
import { createApp } from '../index';

describe('view source fields on collection load', () => {
  let app: Awaited<ReturnType<typeof createApp>>;
  let db: Database;

  beforeEach(async () => {
    app = await createApp({ database: { tablePrefix: '' } });
    db = app.db;
  });

  afterEach(async () => {
    await app.destroy();
  });

  // Persist the raw source reference without the runtime options inherited from it.
  async function persistCollection(name: string, fields: Record<string, unknown>[], options = {}) {
    await db
      .getCollection('collections')
      .model.create({ key: uid(), name, options: { timestamps: false, ...options } }, { hooks: false });
    for (const { name: fieldName, type, ...fieldOptions } of fields) {
      await db
        .getCollection('fields')
        .model.create(
          { key: uid(), collectionName: name, name: fieldName, type, options: fieldOptions },
          { hooks: false },
        );
    }
  }

  async function persistSourceCollections() {
    await db.sequelize.query('CREATE TABLE project_monthly (id INTEGER PRIMARY KEY, project_id INTEGER)');
    await db.sequelize.query('INSERT INTO project_monthly (id, project_id) VALUES (3, 278)');
    await persistCollection('project_monthly', [
      { name: 'id', type: 'integer', field: 'id', primaryKey: true },
      { name: 'project_id', type: 'integer', field: 'project_id' },
      { name: 'project', type: 'belongsTo', target: 'project', foreignKey: 'project_id', targetKey: 'id' },
    ]);
    await persistCollection('project', [
      { name: 'id', type: 'integer', primaryKey: true },
      { name: 'name', type: 'string' },
    ]);
  }

  async function persistView(name: string, source: string) {
    await db.sequelize.query(`CREATE VIEW ${name} AS SELECT id, project_id FROM project_monthly`);
    await persistCollection(
      name,
      [
        { name: 'id', type: 'integer' },
        { name: 'project_id', type: 'integer' },
        { name: 'project', type: 'belongsTo', source },
      ],
      { view: true },
    );
  }

  async function verifyProjectGet(viewName: string) {
    const response = await app.agent().resource(`${viewName}.project`, 3).get();
    expect(response.status).toBe(200);
    expect(response.body.data).toMatchObject({ id: 278, name: 'Beta' });
  }

  it('loads a view association after its deferred source association', async () => {
    await persistSourceCollections();
    await persistView('view_project_monthly', 'project_monthly.project');

    await db.getRepository<CollectionRepository>('collections').load();
    await db.getCollection('project').sync();
    await db.getRepository('project').create({ values: { id: 278, name: 'Beta' } });

    const list = await app.agent().resource('view_project_monthly').list();
    expect(list.status).toBe(200);
    expect(list.body.data).toEqual([{ id: 3, project_id: 278 }]);
    await verifyProjectGet('view_project_monthly');
  });

  it.each([false, true])(
    'loads chained view sources independently of metadata order (reversed: %s)',
    async (reversed) => {
      await persistSourceCollections();
      const views = [
        ['view_project_outer', 'view_project_inner.project'],
        ['view_project_inner', 'project_monthly.project'],
      ];
      for (const [name, source] of reversed ? [...views].reverse() : views) {
        await persistView(name, source);
      }

      await db.getRepository<CollectionRepository>('collections').load();
      await db.getCollection('project').sync();
      await db.getRepository('project').create({ values: { id: 278, name: 'Beta' } });

      await verifyProjectGet('view_project_inner');
      await verifyProjectGet('view_project_outer');
    },
  );

  it('keeps id as the only primary key when its source is loaded separately', async () => {
    await persistSourceCollections();
    db.collection({ name: 'code_source', autoGenId: false, timestamps: false, fields: [] });
    await persistCollection('code_source', [{ name: 'id', type: 'integer', primaryKey: true }], { from: 'db2cm' });
    await db.sequelize.query('CREATE VIEW view_source_id AS SELECT id, project_id FROM project_monthly');
    await persistCollection(
      'view_source_id',
      [
        { name: 'id', type: 'integer', source: 'code_source.id' },
        { name: 'project_id', type: 'integer', primaryKey: true },
      ],
      { view: true },
    );

    await db.getRepository<CollectionRepository>('collections').load();

    expect(db.getCollection('view_source_id').model.primaryKeyAttributes).toEqual(['id']);
  });

  it.each([false, true])('keeps through view columns available (source columns: %s)', async (sourceColumns) => {
    await persistSourceCollections();
    await db.sequelize.query('CREATE VIEW membership_view AS SELECT id, project_id FROM project_monthly');
    await persistCollection(
      'membership_view',
      sourceColumns
        ? [
            { name: 'monthlyKey', type: 'integer', source: 'project_monthly.id' },
            { name: 'projectKey', type: 'integer', source: 'project_monthly.project_id' },
          ]
        : [
            { name: 'id', type: 'integer' },
            { name: 'project_id', type: 'integer' },
          ],
      { view: true, autoGenId: !sourceColumns },
    );
    await db.getCollection('fields').model.create(
      {
        key: uid(),
        collectionName: 'project',
        name: 'monthlies',
        type: 'belongsToMany',
        options: {
          target: 'project_monthly',
          through: 'membership_view',
          sourceKey: 'id',
          targetKey: 'id',
          foreignKey: sourceColumns ? 'projectKey' : 'project_id',
          otherKey: sourceColumns ? 'monthlyKey' : 'id',
        },
      },
      { hooks: false },
    );

    await db.getRepository<CollectionRepository>('collections').load();
    await db.getCollection('project').sync();
    await db.getRepository('project').create({ values: { id: 278, name: 'Beta' } });

    const response = await app.agent().resource('project.monthlies', 278).list();
    expect(response.status).toBe(200);
    expect(response.body.data).toMatchObject([{ id: 3, project_id: 278 }]);
  });

  it('preserves loading of unrelated source cycles', async () => {
    await persistSourceCollections();
    await persistView('view_cycle_a', 'view_cycle_b.project');
    await persistView('view_cycle_b', 'view_cycle_a.project');

    await expect(db.getRepository<CollectionRepository>('collections').load()).resolves.toContain('view_cycle_a');
  });
});
