import test from 'node:test';
import assert from 'node:assert/strict';
import { nextHighlightSyncCursor } from '../src/data/highlightSyncCursor.ts';

test('a late offline upload is received using the server cursor', () => {
  const t0 = '2026-12-01T10:00:00.000Z';
  const t1 = '2026-12-01T11:00:00.000Z';
  const t2 = '2026-12-01T12:00:00.000Z';
  const uploaded = { id: 'a', updated_at: t0, synced_at: t2 };
  const cursor = nextHighlightSyncCursor(null, [{ synced_at: t1 }]);
  // The server query uses synced_at >= cursor, including equal timestamps.
  const received = [uploaded].filter((row) => row.synced_at >= cursor);
  assert.deepEqual(received, [uploaded]);
  assert.equal(nextHighlightSyncCursor(cursor, received), t2);
  assert.equal(nextHighlightSyncCursor(t2, []), t2);
});

test('cursor preserves PostgreSQL sub-millisecond precision', () => {
  const earlier = '2026-12-01T12:00:00.123001+00:00';
  const later = '2026-12-01T12:00:00.123999+00:00';
  assert.equal(nextHighlightSyncCursor(later, [{ synced_at: earlier }]), later);
  assert.equal(nextHighlightSyncCursor(earlier, [{ synced_at: later }]), later);
});
