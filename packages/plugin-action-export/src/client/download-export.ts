interface ExportResource {
  export(params: Record<string, unknown>, options: Record<string, unknown>): Promise<{ data: Blob }>;
}

/** Uses the same authenticated resource request, including APIClient's tenant and role headers. */
export async function downloadExportResponse(
  resource: ExportResource,
  params: Record<string, unknown>,
  columns: unknown,
  data: Blob,
) {
  if (!data.type.includes('application/json')) return data;
  const body = JSON.parse(await data.text());
  const result = body.data ?? body;
  if (typeof result.downloadId !== 'string' || !/^[a-f0-9-]{36}$/.test(result.downloadId)) {
    throw new Error('Invalid export download response');
  }
  const response = await resource.export(
    { ...params, downloadId: result.downloadId },
    { method: 'post', data: { columns }, responseType: 'blob' },
  );
  return response.data;
}
