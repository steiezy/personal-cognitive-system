// Ordered SQL migration files applied by local.mjs. Keep this module side-effect free
// so quality checks can read the list without starting the service.
export const migrations = Object.freeze([
  "0000_journal.sql",
  "0001_related_records.sql",
  "0002_continue_record.sql",
  "0003_course_chapters.sql"
]);
