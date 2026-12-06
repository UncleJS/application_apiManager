-- Every date/time column ends in _UTC (values are stored in UTC and the name
-- says so). RENAME COLUMN keeps the data, type, nullability and indexes
-- (idx_access_*_time and idx_session_last_activity follow the column).
-- IF EXISTS makes a re-run after a partial failure a no-op for the tables
-- already done. last_activity_utc -> last_activity_UTC only changes the case;
-- MariaDB 11.8 applies that rename (lookups are case-insensitive either way).
ALTER TABLE organizations
  RENAME COLUMN IF EXISTS created_at_utc TO created_UTC,
  RENAME COLUMN IF EXISTS updated_at_utc TO updated_UTC;
--> statement-breakpoint
ALTER TABLE users
  RENAME COLUMN IF EXISTS created_at_utc TO created_UTC,
  RENAME COLUMN IF EXISTS updated_at_utc TO updated_UTC;
--> statement-breakpoint
ALTER TABLE api_definitions
  RENAME COLUMN IF EXISTS created_at_utc TO created_UTC,
  RENAME COLUMN IF EXISTS updated_at_utc TO updated_UTC;
--> statement-breakpoint
ALTER TABLE user_api_permissions
  RENAME COLUMN IF EXISTS created_at_utc TO created_UTC;
--> statement-breakpoint
ALTER TABLE access_windows
  RENAME COLUMN IF EXISTS created_at_utc TO created_UTC;
--> statement-breakpoint
ALTER TABLE access_logs
  RENAME COLUMN IF EXISTS created_at_utc TO created_UTC;
--> statement-breakpoint
ALTER TABLE sessions
  RENAME COLUMN IF EXISTS created_at_utc TO created_UTC,
  RENAME COLUMN IF EXISTS last_activity_utc TO last_activity_UTC,
  RENAME COLUMN IF EXISTS expires_at_utc TO expires_UTC,
  RENAME COLUMN IF EXISTS revoked_at_utc TO revoked_UTC;
--> statement-breakpoint
ALTER TABLE audit_logs
  RENAME COLUMN IF EXISTS created_at_utc TO created_UTC;
