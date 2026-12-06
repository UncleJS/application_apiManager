-- Lookup rows for gateway API tokens: the deny reasons the gateway records for
-- them (DENY_REASON_CODES in proxy.ts), and the audit entity and actions for
-- token create and revoke. INSERT IGNORE keeps a re-run a no-op.
INSERT IGNORE INTO deny_reasons (code, message) VALUES
  ('TOKEN_EXPIRED', 'Gateway token expired'),
  ('TOKEN_REVOKED', 'Gateway token revoked'),
  ('TOKEN_SCOPE_DENIED', 'API not in gateway token scope'),
  ('SESSION_TOKEN_NOT_ACCEPTED', 'Session tokens not accepted on the gateway');
--> statement-breakpoint
INSERT IGNORE INTO audit_entities (name) VALUES
  ('gateway_token');
--> statement-breakpoint
INSERT IGNORE INTO audit_actions (code) VALUES
  ('GATEWAY_TOKEN_CREATE'),
  ('GATEWAY_TOKEN_REVOKE');
