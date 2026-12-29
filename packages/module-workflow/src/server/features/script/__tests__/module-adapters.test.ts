import { describe, expect, it } from 'vitest';

import { JOB_STATUS } from '../../../constants';
import { ScriptInstruction } from '../script.instruction';

describe('workflow script module adapters', () => {
  it.each(['@tego/server', '@tachybase/database', '@tachybase/server'])(
    'isolates concurrent %s adapters and omits the internal resolver from script options',
    async (moduleName) => {
      const instruction = new ScriptInstruction({ app: { db: {}, modules: {} } } as any);
      const run = (adapterId?: string) => {
        const options = {};
        if (adapterId) {
          Object.defineProperty(options, Symbol.for('@tachybase/module-workflow.script-module-resolver'), {
            value: (name: string, exports: object) => (name === moduleName ? { ...exports, adapterId } : exports),
          });
        }
        return instruction.run(
          {
            id: 1,
            config: {
              type: 'ts',
              code: `import * as server from '${moduleName}';
            export default async (_data, options) => {
              await Promise.resolve();
              return [server.adapterId || null, Object.getOwnPropertySymbols(options).length, typeof server.FilterParser];
            }`,
            },
          } as any,
          undefined,
          { options } as any,
        );
      };

      expect(await Promise.all([run('first'), run('second'), run()])).toEqual([
        { status: JOB_STATUS.RESOLVED, result: ['first', 0, 'function'] },
        { status: JOB_STATUS.RESOLVED, result: ['second', 0, 'function'] },
        { status: JOB_STATUS.RESOLVED, result: [null, 0, 'function'] },
      ]);
    },
  );

  it('keeps explicitly registered legacy modules ahead of the compatibility alias', async () => {
    const instruction = new ScriptInstruction({
      app: { db: {}, modules: { '@tachybase/database': { marker: 'registered' } } },
    } as any);
    const result = await instruction.run(
      {
        id: 1,
        config: {
          type: 'ts',
          code: `import { marker } from '@tachybase/database';
            export default async () => marker;`,
        },
      } as any,
      undefined,
      { options: {} } as any,
    );
    expect(result).toEqual({ status: JOB_STATUS.RESOLVED, result: 'registered' });
  });
});
