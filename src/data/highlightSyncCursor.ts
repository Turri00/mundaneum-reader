// PostgreSQL timestamps can have microseconds, which Date.parse truncates.
function compareTimestamps(left: string, right: string): number {
  const milliseconds = Date.parse(left) - Date.parse(right);
  if (milliseconds !== 0) return milliseconds;
  const remainder = (value: string): string =>
    (value.match(/\.(\d+)(?:Z|[+-]\d\d(?::?\d\d)?)$/i)?.[1] ?? '').padEnd(9, '0').slice(3, 9);
  return remainder(left).localeCompare(remainder(right));
}

export function nextHighlightSyncCursor(
  previous: string | null, rows: ReadonlyArray<{ synced_at?: string }>,
): string | null {
  let cursor = previous;
  for (const row of rows) {
    if (!row.synced_at || !Number.isFinite(Date.parse(row.synced_at))) continue;
    if (!cursor || compareTimestamps(row.synced_at, cursor) > 0) cursor = row.synced_at;
  }
  return cursor;
}
