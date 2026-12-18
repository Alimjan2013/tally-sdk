/**
 * The stamp of a user's core (facts, judgments, things): it changes whenever any of them is added, changed,
 * undone or removed. The read side (read-model.ts) keeps what it built with the stamp of the core it built
 * from, and the shared core (core.ts) is kept while its stamp matches.
 */
/** Bump when the projection or report code changes what it builds: every user's read side is rebuilt on next read. */
export const READ_MODEL_VERSION = 2;

/** A stamp of the core: changes whenever a fact, judgment or thing is added, changed, undone or removed. */
export const STAMP = `concat_ws('|', ${READ_MODEL_VERSION},
  (select count(*) || ',' || coalesce(max(updated_at)::text, '') from facts),
  (select count(*) || ',' || coalesce(max(created_at)::text, '') || ',' || coalesce(max(undone_at)::text, '') from judgments),
  (select count(*) || ',' || coalesce(max(updated_at)::text, '') from things))`;
export const STAMP_SQL = `select ${STAMP} as v`;
