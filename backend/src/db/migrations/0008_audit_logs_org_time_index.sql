-- Index for one organisation's audit trail, newest first:
-- WHERE organization_id = ? ORDER BY created_UTC DESC LIMIT n. Same shape as
-- idx_access_org_time on access_logs. organization_id leads, so it also serves
-- the fk_audit_org foreign key. Added in place; audit writes continue meanwhile.
CREATE INDEX `idx_audit_org_time` ON `audit_logs` (`organization_id`,`created_UTC`);
