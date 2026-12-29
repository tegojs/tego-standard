import { Database, Op } from '@tego/server';

import applyTenantFilter, {
  applyLegacyTenantClaim,
  applyTenantAssociationFilters,
  applyTenantFilterToContext,
  filterTenantAssociationRows,
} from '../helpers/tenant-filter';

describe('applyTenantFilter', () => {
  it('should merge tenant filter for list actions', () => {
    const mergeParams = vi.fn();
    const ctx = {
      state: {
        currentTenantId: 'tenant-a',
      },
      action: {
        actionName: 'list',
        params: {
          filter: {
            status: 'published',
          },
        },
        mergeParams,
      },
    };

    applyTenantFilter(ctx);

    expect(mergeParams).toHaveBeenCalledWith({
      filter: {
        $and: [{ status: 'published' }, { tenantId: 'tenant-a' }],
      },
    });
  });

  it('should preserve falsy values in non-logical filter arrays', () => {
    const mergeParams = vi.fn();
    const ctx = {
      state: {
        currentTenantId: 'tenant-a',
      },
      action: {
        actionName: 'list',
        params: {
          filter: {
            status: {
              $in: [0, false, '', null, 'published'],
            },
          },
        },
        mergeParams,
      },
    };

    applyTenantFilter(ctx);

    expect(mergeParams).toHaveBeenCalledWith({
      filter: {
        $and: [
          {
            status: {
              $in: [0, false, '', null, 'published'],
            },
          },
          { tenantId: 'tenant-a' },
        ],
      },
    });
  });

  it('should only remove empty objects from logical filter arrays', () => {
    const mergeParams = vi.fn();
    const ctx = {
      state: {
        currentTenantId: 'tenant-a',
      },
      action: {
        actionName: 'list',
        params: {
          filter: {
            $or: [{ tenantId: 'tenant-b' }, { status: false }],
            status: {
              $in: [false, 0],
            },
          },
        },
        mergeParams,
      },
    };

    applyTenantFilter(ctx);

    expect(mergeParams).toHaveBeenCalledWith({
      filter: {
        $and: [
          {
            $or: [{ status: false }],
            status: {
              $in: [false, 0],
            },
          },
          { tenantId: 'tenant-a' },
        ],
      },
    });
  });

  it('should apply tenant filter when current tenant id is numeric zero', () => {
    const mergeParams = vi.fn();
    const ctx = {
      state: {
        currentTenantId: 0,
      },
      action: {
        actionName: 'list',
        params: {
          filter: {
            status: 'published',
          },
        },
        mergeParams,
      },
    };

    applyTenantFilter(ctx);

    expect(mergeParams).toHaveBeenCalledWith({
      filter: {
        $and: [{ status: 'published' }, { tenantId: 0 }],
      },
    });
  });

  it('should include legacy records for read actions when the current tenant is allowed', () => {
    const mergeParams = vi.fn();
    const ctx = {
      state: {
        currentTenantId: 'tenant-a',
        currentLegacyDataTenantIds: ['tenant-a'],
      },
      action: {
        actionName: 'list',
        params: {
          filter: {
            status: 'published',
          },
        },
        mergeParams,
      },
    };

    applyTenantFilter(ctx);

    expect(mergeParams).toHaveBeenCalledWith({
      filter: {
        $and: [
          { status: 'published' },
          {
            $or: [{ tenantId: 'tenant-a' }, { tenantId: null }],
          },
        ],
      },
    });
  });

  it('should not include legacy records for update actions', () => {
    const mergeParams = vi.fn();
    const ctx = {
      state: {
        currentTenantId: 'tenant-a',
        currentLegacyDataTenantIds: ['tenant-a'],
      },
      action: {
        actionName: 'update',
        params: {
          filter: {
            status: 'draft',
          },
          values: {
            title: 'Post',
          },
        },
        mergeParams,
      },
    };

    applyTenantFilter(ctx);

    expect(mergeParams).toHaveBeenCalledWith({
      filter: {
        $and: [{ status: 'draft' }, { tenantId: 'tenant-a' }],
      },
      values: {
        title: 'Post',
      },
    });
  });

  it('should merge tenant filter for export actions', () => {
    const mergeParams = vi.fn();
    const ctx = {
      state: {
        currentTenantId: 'tenant-a',
      },
      action: {
        actionName: 'export',
        params: {
          filter: {
            tenantId: 'tenant-b',
          },
        },
        mergeParams,
      },
    };

    applyTenantFilter(ctx);

    expect(mergeParams).toHaveBeenCalledWith({
      filter: {
        tenantId: 'tenant-a',
      },
    });
  });

  it('should inject tenantId into create values', () => {
    const mergeParams = vi.fn();
    const ctx = {
      state: {
        currentTenant: {
          id: 'tenant-b',
        },
      },
      action: {
        actionName: 'create',
        params: {
          values: {
            title: 'Post',
          },
        },
        mergeParams,
      },
    };

    applyTenantFilter(ctx);

    expect(mergeParams).toHaveBeenCalledWith({
      values: {
        title: 'Post',
        tenantId: 'tenant-b',
      },
    });
    expect('filter' in ctx.action.params).toBe(false);
  });

  it('should inject tenantId into every record for array create values', () => {
    const mergeParams = vi.fn();
    const ctx = {
      state: {
        currentTenantId: 'tenant-c',
      },
      action: {
        actionName: 'create',
        params: {
          values: [{ title: 'Post 1' }, { title: 'Post 2', tenantId: 'tenant-x' }],
        },
        mergeParams,
      },
    };

    applyTenantFilter(ctx);

    expect(mergeParams).toHaveBeenCalledWith({
      values: [
        {
          title: 'Post 1',
          tenantId: 'tenant-c',
        },
        {
          title: 'Post 2',
          tenantId: 'tenant-c',
        },
      ],
    });
  });

  it('should remove tenantId from update values while keeping the tenant filter', () => {
    const mergeParams = vi.fn();
    const ctx = {
      state: {
        currentTenantId: 'tenant-a',
      },
      action: {
        actionName: 'update',
        params: {
          filter: {
            status: 'draft',
          },
          values: {
            title: 'Post',
            tenantId: 'tenant-b',
          },
        },
        mergeParams,
      },
    };

    applyTenantFilter(ctx);

    expect(mergeParams).toHaveBeenCalledWith({
      filter: {
        $and: [{ status: 'draft' }, { tenantId: 'tenant-a' }],
      },
      values: {
        title: 'Post',
      },
    });
    expect(ctx.action.params.values).toEqual({
      title: 'Post',
    });
  });

  it('should claim only an unassigned legacy record for the current tenant', () => {
    const mergeParams = vi.fn();
    const ctx = {
      state: {
        currentTenantId: 'tenant-a',
      },
      action: {
        actionName: 'update',
        params: {
          filter: {
            $and: [{ title: 'Legacy' }, { tenantId: 'tenant-a' }],
          },
          values: {
            title: 'Claimed',
            tenantId: 'tenant-b',
          },
        },
        mergeParams,
      },
    };

    applyLegacyTenantClaim(ctx);

    expect(mergeParams).toHaveBeenCalledWith({
      filter: {
        $and: [
          {
            $and: [{ title: 'Legacy' }],
          },
          { tenantId: null },
        ],
      },
      values: {
        title: 'Claimed',
        tenantId: 'tenant-a',
      },
    });
    expect(ctx.action.params).toMatchObject({
      filter: {
        $and: [
          {
            $and: [{ title: 'Legacy' }],
          },
          { tenantId: null },
        ],
      },
      values: {
        title: 'Claimed',
        tenantId: 'tenant-a',
      },
    });
  });

  describe('tenantInherited mode', () => {
    it('should use $in filter with current tenant + descendants for list actions', () => {
      const mergeParams = vi.fn();
      const ctx = {
        state: {
          currentTenantId: 'parent-a',
          currentTenancyMode: 'tenantInherited',
          currentTenantDescendantIds: ['child-1', 'child-2', 'grandchild-1'],
        },
        action: {
          actionName: 'list',
          params: {
            filter: {
              status: 'published',
            },
          },
          mergeParams,
        },
      };

      applyTenantFilter(ctx);

      expect(mergeParams).toHaveBeenCalledWith({
        filter: {
          $and: [{ status: 'published' }, { tenantId: { $in: ['parent-a', 'child-1', 'child-2', 'grandchild-1'] } }],
        },
      });
    });

    it('should use $in filter for export actions in inherited mode', () => {
      const mergeParams = vi.fn();
      const ctx = {
        state: {
          currentTenantId: 'parent-a',
          currentTenancyMode: 'tenantInherited',
          currentTenantDescendantIds: ['child-1'],
        },
        action: {
          actionName: 'export',
          params: {
            filter: {},
          },
          mergeParams,
        },
      };

      applyTenantFilter(ctx);

      expect(mergeParams).toHaveBeenCalledWith({
        filter: {
          tenantId: { $in: ['parent-a', 'child-1'] },
        },
      });
    });

    it('should still inject current tenantId on create in inherited mode', () => {
      const mergeParams = vi.fn();
      const ctx = {
        state: {
          currentTenantId: 'parent-a',
          currentTenancyMode: 'tenantInherited',
          currentTenantDescendantIds: ['child-1'],
        },
        action: {
          actionName: 'create',
          params: {
            values: { title: 'New Post' },
          },
          mergeParams,
        },
      };

      applyTenantFilter(ctx);

      expect(mergeParams).toHaveBeenCalledWith({
        values: {
          title: 'New Post',
          tenantId: 'parent-a',
        },
      });
    });

    it('should handle empty descendants list', () => {
      const mergeParams = vi.fn();
      const ctx = {
        state: {
          currentTenantId: 'leaf-a',
          currentTenancyMode: 'tenantInherited',
          currentTenantDescendantIds: [],
        },
        action: {
          actionName: 'list',
          params: { filter: {} },
          mergeParams,
        },
      };

      applyTenantFilter(ctx);

      expect(mergeParams).toHaveBeenCalledWith({
        filter: {
          tenantId: { $in: ['leaf-a'] },
        },
      });
    });
  });

  it('stores association filters in trusted repository options and ignores request includes', () => {
    const targetWhere = { tenantId: 'tenant-a' };
    const target = {
      options: { tenancy: 'tenantScoped' },
      repository: {
        buildQueryOptions: vi.fn(() => ({ where: targetWhere })),
      },
    };
    const collection = {
      options: { tenancy: 'tenantScoped' },
      model: {
        associations: {
          target: { target },
        },
      },
      db: {
        modelCollection: {
          get: vi.fn(() => target),
        },
      },
    };
    const ctx = {
      state: {
        currentTenantId: 'tenant-a',
        currentTenancyMode: 'tenantScoped',
      },
      action: {
        actionName: 'get',
        params: {
          appends: ['target'],
          include: [{ association: 'target', where: { tenantId: 'tenant-b' } }],
        },
        mergeParams: vi.fn(),
      },
    };

    applyTenantFilter(ctx as any, collection as any);

    expect(ctx.state.repositoryQueryOptions.include).toEqual([
      {
        association: 'target',
        required: false,
        where: targetWhere,
      },
    ]);
    expect(ctx.action.params.include).toBeUndefined();
    expect(ctx.action.mergeParams).not.toHaveBeenCalledWith(expect.objectContaining({ include: expect.anything() }));
  });

  it('preserves required trusted association filters while adding tenant visibility', () => {
    const accessWhere = { status: 'visible' };
    const targetWhere = { tenantId: 'tenant-a' };
    const target = {
      options: { tenancy: 'tenantScoped' },
      repository: {
        buildQueryOptions: vi.fn(() => ({ where: targetWhere })),
      },
    };
    const collection = {
      options: { tenancy: 'tenantScoped' },
      model: { associations: { target: { target } } },
      db: { modelCollection: { get: vi.fn(() => target) } },
    };
    const ctx = {
      state: {
        currentTenantId: 'tenant-a',
        currentTenancyMode: 'tenantScoped',
        repositoryQueryOptions: {
          include: [{ association: 'target', required: true, where: accessWhere }],
        },
      },
      action: {
        actionName: 'get',
        params: { appends: ['target'] },
        mergeParams: vi.fn(),
      },
    };

    applyTenantFilter(ctx as any, collection as any);

    expect(ctx.state.repositoryQueryOptions.include[0]).toEqual({
      association: 'target',
      required: true,
      where: { [Op.and]: [accessWhere, targetWhere] },
    });
  });

  it('skips association filtering for resources without collection metadata', () => {
    const ctx = {
      state: { currentTenantId: 'tenant-a' },
      action: { params: { filter: { tenantId: 'tenant-a' } } },
      body: { data: [{ total: 2 }] },
    };

    expect(() => filterTenantAssociationRows(ctx as any, undefined)).not.toThrow();
    expect(ctx.body.data).toEqual([{ total: 2 }]);
  });

  it('preserves already-visible immutable association results', async () => {
    const target = { options: { tenancy: 'tenantScoped' } };
    const collection = {
      model: { associations: { targets: { target } } },
      db: { modelCollection: { get: () => target } },
    };
    const targets = Object.freeze([Object.freeze({ id: 1, tenantId: 'tenant-a' })]);
    const data = Object.freeze({ id: 1, targets });
    const ctx = {
      state: { currentTenantId: 'tenant-a' },
      action: { params: { appends: ['targets'] } },
      body: { data },
    };

    await expect(filterTenantAssociationRows(ctx as any, collection as any)).resolves.toBeUndefined();
    expect(ctx.body.data).toBe(data);
    expect(ctx.body.data.targets).toBe(targets);
  });

  it('fails closed when an expanded tenant row has no verifiable ownership', async () => {
    const target = {
      options: { tenancy: 'tenantScoped', legacyDataTenantIds: ['tenant-a'] },
    };
    const collection = {
      model: { associations: { target: { target } } },
      db: { modelCollection: { get: () => target } },
    };
    const ctx = {
      state: { currentTenantId: 'tenant-a' },
      action: { params: { appends: ['target'] } },
      body: { data: { target: { id: 1, title: 'ownership not selected' } } },
    };

    await filterTenantAssociationRows(ctx as any, collection as any);

    expect(ctx.body.data.target).toBeNull();
  });

  it.each([undefined, null])('does not reuse string-key ownership for an invalid primary key (%s)', async (id) => {
    const visible = { id: String(id), title: 'verified' };
    const target = {
      options: { tenancy: 'tenantScoped' },
      model: {
        primaryKeyAttribute: 'id',
        findAll: vi.fn().mockResolvedValue([{ id: String(id), tenantId: 'tenant-a' }]),
      },
    };
    const collection = {
      model: { associations: { targets: { target } } },
      db: { modelCollection: { get: () => target } },
    };
    const ctx = {
      state: { currentTenantId: 'tenant-a' },
      action: { params: { appends: ['targets'] } },
      body: { data: { targets: [visible, { id, title: 'unverifiable' }] } },
    };

    await filterTenantAssociationRows(ctx as any, collection as any);

    expect(ctx.body.data.targets).toEqual([visible]);
    expect(target.model.findAll).toHaveBeenCalledTimes(1);
  });

  it('preserves existing association filters for a view without a tenant mode', () => {
    const target = {
      isView: () => true,
      options: {},
    };
    const collection = {
      model: {
        associations: {
          report: { target },
        },
      },
      db: {
        modelCollection: {
          get: vi.fn(() => target),
        },
      },
    };
    const options = {
      appends: ['report'],
      include: [{ association: 'report', where: { published: true } }],
    };

    expect(applyTenantAssociationFilters(options, collection as any, { currentTenantId: 'tenant-a' })).toEqual({
      appends: ['report'],
      include: [{ association: 'report', where: { published: true } }],
    });
  });

  it('filters a tenant-scoped view association by its physical tenantId column', () => {
    const targetWhere = { tenantId: 'tenant-a' };
    const target = {
      isView: () => true,
      options: { tenancy: 'tenantScoped' },
      getField: () => ({ options: { type: 'string' } }),
      model: { rawAttributes: { tenantId: { type: { key: 'STRING' } } } },
      repository: {
        buildQueryOptions: vi.fn(({ filter }) => {
          expect(filter).toEqual({ tenantId: 'tenant-a' });
          return { where: targetWhere };
        }),
      },
    };
    const collection = {
      model: {
        associations: {
          report: { target },
        },
      },
      db: {
        modelCollection: {
          get: vi.fn(() => target),
        },
      },
    };

    const options = applyTenantAssociationFilters(
      { appends: ['report'] },
      collection as any,
      { currentTenantId: 'tenant-a' } as any,
    );

    expect(options.include).toEqual([
      {
        association: 'report',
        required: false,
        where: targetWhere,
      },
    ]);
  });

  describe('applyTenantFilterToContext', () => {
    it('scopes tenant-aware associations used by the root filter', () => {
      const targetWhere = { tenantId: 'tenant-a' };
      const target = {
        options: { tenancy: 'tenantScoped' },
        repository: {
          buildQueryOptions: vi.fn(() => ({ where: targetWhere })),
        },
      };
      const collection = {
        options: { tenancy: 'shared' },
        model: {
          associations: {
            project: { target },
          },
        },
        db: {
          modelCollection: {
            get: vi.fn(() => target),
          },
        },
      };
      const filter = { project: { name: 'Visible' } };

      const options = applyTenantFilterToContext(
        { state: { currentTenantId: 'tenant-a' } },
        collection as any,
        'list',
        { filter },
      );

      expect(options.filter).toBe(filter);
      expect(options.include).toEqual([
        {
          association: 'project',
          required: false,
          where: targetWhere,
        },
      ]);
    });

    it('scopes requested tenant associations without adding them to the root filter', () => {
      const rootFilter = { status: 'active' };
      const targetWhere = { tenantId: 'tenant-a' };
      const target = {
        name: 'projects',
        options: { tenancy: 'tenantScoped' },
        repository: {
          buildQueryOptions: vi.fn(({ filter }) => {
            expect(filter).toEqual({ tenantId: 'tenant-a' });
            return { where: targetWhere };
          }),
        },
      };
      const collection = {
        model: {
          associations: {
            project: { target },
          },
        },
        db: {
          modelCollection: {
            get: vi.fn(() => target),
          },
        },
      };

      const options = applyTenantAssociationFilters(
        { filter: rootFilter, appends: ['project'] },
        collection as any,
        { currentTenantId: 'tenant-a' } as any,
      );

      expect(options.filter).toBe(rootFilter);
      expect(options.include).toEqual([
        {
          association: 'project',
          required: false,
          where: targetWhere,
        },
      ]);
    });

    it('should merge tenant filter into repository read options', () => {
      const options = applyTenantFilterToContext(
        {
          state: {
            currentTenantId: 'tenant-a',
          },
        },
        {
          options: {
            tenancy: 'tenantScoped',
          },
        },
        'list',
        {
          filter: {
            status: 'published',
          },
        },
      );

      expect(options).toMatchObject({
        filter: {
          $and: [{ status: 'published' }, { tenantId: 'tenant-a' }],
        },
      });
    });

    it('should remove tenantId from repository update values and keep write filter scoped', () => {
      const options = applyTenantFilterToContext(
        {
          state: {
            currentTenantId: 'tenant-a',
          },
        },
        {
          options: {
            tenancy: 'tenantScoped',
          },
        },
        'update',
        {
          filter: {
            title: 'same-title',
          },
          values: {
            title: 'updated',
            tenantId: 'tenant-b',
          },
        },
      );

      expect(options).toMatchObject({
        filter: {
          $and: [{ title: 'same-title' }, { tenantId: 'tenant-a' }],
        },
        values: {
          title: 'updated',
        },
      });
    });

    it('should use current tenant and descendants for inherited repository reads', () => {
      const options = applyTenantFilterToContext(
        {
          state: {
            currentTenantId: 'parent-a',
            currentTenantDescendantIds: ['child-a'],
          },
        },
        {
          options: {
            tenancy: 'tenantInherited',
          },
        },
        'aggregate',
        {
          filter: {
            status: 'published',
          },
        },
      );

      expect(options).toMatchObject({
        filter: {
          $and: [{ status: 'published' }, { tenantId: { $in: ['parent-a', 'child-a'] } }],
        },
      });
    });

    it('should leave shared collection repository options unchanged', () => {
      const options = {
        filter: {
          title: 'shared',
        },
      };

      expect(
        applyTenantFilterToContext(
          {
            state: {
              currentTenantId: 'tenant-a',
            },
          },
          {
            options: {
              tenancy: 'shared',
            },
          },
          'list',
          options,
        ),
      ).toBe(options);
    });
  });
});

describe('projected tenant association ownership', () => {
  it.each(['tenantScoped', 'tenantInherited'])(
    'keeps authorized projected rows with one ownership query per target (%s)',
    async (tenancy) => {
      const db = new Database({ dialect: 'sqlite', storage: ':memory:', logging: false });
      try {
        db.collection({
          name: 'projectedParents',
          fields: [{ name: 'items', type: 'hasMany', target: 'projectedItems', foreignKey: 'parentId' }],
        });
        db.collection({
          name: 'projectedItems',
          tenancy,
          legacyDataTenantIds: ['A'],
          fields: [
            { name: 'title', type: 'string' },
            { name: 'tenantId', type: 'string' },
          ],
        });
        await db.sync();
        const collection = db.getCollection('projectedParents');
        const target = db.getCollection('projectedItems');
        for (let index = 0; index < 2; index++) {
          const parent = await collection.model.create({});
          await target.model.bulkCreate([
            { title: 'current', tenantId: 'A', parentId: parent.get('id') },
            { title: 'descendant', tenantId: 'A-child', parentId: parent.get('id') },
            { title: 'foreign', tenantId: 'B', parentId: parent.get('id') },
            { title: 'legacy', tenantId: null, parentId: parent.get('id') },
          ]);
        }
        await db.sequelize.transaction(async (transaction) => {
          const params = { appends: ['items'], except: ['items.tenantId'] };
          const ctx = {
            state: { currentTenantId: 'A', currentTenantDescendantIds: ['A-child'] },
            action: { params },
            transaction,
            body: await collection.repository.find({
              ...applyTenantFilterToContext(
                { state: { currentTenantId: 'A', currentTenantDescendantIds: ['A-child'] } },
                collection,
                'list',
                params,
              ),
              transaction,
            }),
          };
          const ownershipReads = vi.spyOn(target.model, 'findAll');
          const beforeFind = vi.fn();
          target.model.addHook('beforeFind', beforeFind);
          await filterTenantAssociationRows(ctx as any, collection);
          const expected = tenancy === 'tenantInherited' ? ['current', 'descendant', 'legacy'] : ['current', 'legacy'];
          expect(ctx.body).toHaveLength(2);
          for (const parent of ctx.body) {
            const items = parent.toJSON().items;
            expect(items.map((item) => item.title).sort()).toEqual(expected);
            expect(items.every((item) => !Object.hasOwn(item, 'tenantId'))).toBe(true);
          }
          expect(ownershipReads).toHaveBeenCalledTimes(1);
          expect(ownershipReads).toHaveBeenCalledWith(expect.objectContaining({ transaction }));
          expect(beforeFind).toHaveBeenCalledTimes(1);
        });
      } finally {
        await db.close();
      }
    },
  );
});
