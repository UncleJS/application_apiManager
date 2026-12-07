-- Audit rows record which row an action changed (target_id; no foreign key,
-- it points at the table named by entity_id) and the before/after values of
-- the changed fields (changes_json). Both nullable, added at the end: MariaDB
-- adds them instantly, without a table rebuild. idx_audit_time serves the
-- newest-first list over all organisations; it is built in place.
ALTER TABLE `audit_logs` ADD `target_id` int;--> statement-breakpoint
ALTER TABLE `audit_logs` ADD `changes_json` text;--> statement-breakpoint
CREATE INDEX `idx_audit_time` ON `audit_logs` (`created_UTC`);