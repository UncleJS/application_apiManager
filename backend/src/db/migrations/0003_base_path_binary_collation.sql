-- Base paths are matched exactly and case-sensitively (see src/basePath.ts).
-- A binary collation makes the unique index and every comparison on
-- base_path case-sensitive too, so `/Acme` and `/acme` are distinct values.
ALTER TABLE api_definitions
  MODIFY base_path VARCHAR(200) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL;
--> statement-breakpoint
-- The gateway refuses requests that cross a pre-existing cross-org overlap.
INSERT IGNORE INTO deny_reasons (code, message) VALUES
  ('BASE_PATH_OWNERSHIP_CONFLICT', 'Base path overlaps an API of another organization');
