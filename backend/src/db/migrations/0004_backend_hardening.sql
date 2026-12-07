-- Phase 2 backend hardening.
-- Forced password change: set for the bootstrap admin, cleared by POST /auth/password.
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS must_change_password TINYINT(1) NOT NULL DEFAULT 0;
--> statement-breakpoint
-- An existing bootstrap admin may still use the password from the env file, so
-- it must pick a new one at its next login. Runs once, with this migration.
UPDATE users SET must_change_password = 1 WHERE username = 'global-admin';
--> statement-breakpoint
-- Auth events (failed logins for unknown usernames, rate-limit hits) have no
-- acting user, and sometimes no organization.
ALTER TABLE audit_logs
  MODIFY user_id INT NULL,
  MODIFY organization_id INT NULL;
--> statement-breakpoint
-- Every code the gateway can record (see DENY_REASON_CODES in src/proxy.ts).
INSERT IGNORE INTO deny_reasons (code, message) VALUES
  ('SESSION_EXPIRED', 'Session expired'),
  ('PASSWORD_CHANGE_REQUIRED', 'Password change required');
--> statement-breakpoint
INSERT IGNORE INTO audit_entities (name) VALUES
  ('session'),
  ('auth');
--> statement-breakpoint
INSERT IGNORE INTO audit_actions (code) VALUES
  ('LOGIN_SUCCESS'),
  ('LOGIN_FAILURE'),
  ('LOGIN_RATE_LIMITED'),
  ('LOGOUT'),
  ('SESSION_REVOKE'),
  ('PASSWORD_CHANGE'),
  ('BOOTSTRAP_ADMIN_CREATE');
