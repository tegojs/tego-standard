import { describe, expect, it, vi } from 'vitest';

import { JOB_STATUS } from '../../../constants';
import { TriggerInstruction } from '../TriggerInstruction';

describe('TriggerInstruction', () => {
  it('uses the installed workflow plugin from the processor when the instruction has no bound plugin', async () => {
    const repository = { findOne: vi.fn().mockResolvedValue(null) };
    const db = { getRepository: vi.fn().mockReturnValue(repository) };
    const workflow = {
      db,
      app: {},
      getLogger: vi.fn().mockReturnValue({ warn: vi.fn(), error: vi.fn() }),
    };
    const instruction = new TriggerInstruction(undefined as any);

    const result = await instruction.run(
      { id: 1, config: { workflowKey: 'child-workflow' } } as any,
      { result: {} } as any,
      { options: { plugin: workflow }, transaction: null } as any,
    );

    expect(result).toEqual({
      status: JOB_STATUS.FAILED,
      result: 'Workflow with key "child-workflow" not found or disabled',
    });
    expect(db.getRepository).toHaveBeenCalledWith('workflows');
  });
});
