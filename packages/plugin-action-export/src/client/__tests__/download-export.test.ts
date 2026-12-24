import { Blob } from 'node:buffer';

import { describe, expect, it, vi } from 'vitest';

import { downloadExportResponse } from '../download-export';

describe('authenticated export download', () => {
  it('requests a private download through the original API resource with the same query and columns', async () => {
    const downloadId = '12345678-1234-4123-8123-123456789012';
    const file = new Blob(['xlsx']);
    const resource = { export: vi.fn().mockResolvedValue({ data: file }) };
    const params = { filter: '{}', title: 'Records' };
    const columns = [{ dataIndex: ['title'] }];
    const response = new Blob([JSON.stringify({ data: { downloadId } })], { type: 'application/json' });

    expect(await downloadExportResponse(resource, params, columns, response)).toBe(file);
    expect(resource.export).toHaveBeenCalledWith(
      { ...params, downloadId },
      { method: 'post', data: { columns }, responseType: 'blob' },
    );
  });

  it('rejects an old public filename response instead of navigating without authentication', async () => {
    const resource = { export: vi.fn() };
    const response = new Blob([JSON.stringify({ data: { filename: '/storage/uploads/private.xlsx' } })], {
      type: 'application/json',
    });
    await expect(downloadExportResponse(resource, {}, [], response)).rejects.toThrow(
      'Invalid export download response',
    );
    expect(resource.export).not.toHaveBeenCalled();
  });
});
