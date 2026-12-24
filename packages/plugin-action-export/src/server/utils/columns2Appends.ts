export function columns2Appends(columns, ctx, rootCollection = ctx.db.getCollection(ctx.action.resourceName)) {
  const db = rootCollection.db || ctx.db;
  const appends = new Set([]);
  for (const column of columns) {
    let collection = rootCollection;
    const appendColumns = [];
    for (let i = 0, iLen = column.dataIndex.length; i < iLen; i++) {
      const field = collection.getField(column.dataIndex[i]);
      if (field?.target) {
        appendColumns.push(column.dataIndex[i]);
        collection = db.getCollection(field.target);
      }
    }
    if (appendColumns.length > 0) {
      appends.add(appendColumns.join('.'));
    }
  }
  return Array.from(appends);
}
