import type Database from 'better-sqlite3';

// Run before deleting tracks in the same transaction. Detaching an open review
// without closing it in the same statement can collide with Main's active review.
export function closeAndDetachTrackReviews(
  sqlite: Database.Database,
  trackIds: readonly string[],
): void {
  if (!trackIds.length) return;
  sqlite
    .prepare(
      `UPDATE reviews
       SET status = 'closed', track_id = NULL, version = version + 1, updated_at = ?
       WHERE track_id IN (${trackIds.map(() => '?').join(', ')})`,
    )
    .run(new Date().toISOString(), ...trackIds);
}
