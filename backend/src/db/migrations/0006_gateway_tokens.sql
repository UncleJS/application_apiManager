-- Gateway API tokens: scoped, revocable credentials for the gateway.
-- gateway_tokens keeps only the SHA-256 of each token (token_hash) and its
-- public prefix (token_prefix: unique, used for the lookup, shown in the UI).
-- gateway_token_apis lists the APIs a token may call. access_logs gets
-- gateway_token_id: the token a gateway request used, NULL otherwise.
CREATE TABLE `gateway_token_apis` (
	`id` bigint AUTO_INCREMENT NOT NULL,
	`token_id` bigint NOT NULL,
	`api_id` int NOT NULL,
	CONSTRAINT `gateway_token_apis_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_gateway_token_api` UNIQUE(`token_id`,`api_id`)
);
--> statement-breakpoint
CREATE TABLE `gateway_tokens` (
	`id` bigint AUTO_INCREMENT NOT NULL,
	`user_id` int NOT NULL,
	`organization_id` int NOT NULL,
	`name` varchar(100) NOT NULL,
	`token_prefix` varchar(32) NOT NULL,
	`token_hash` char(64) NOT NULL,
	`created_UTC` datetime NOT NULL,
	`expires_UTC` datetime NOT NULL,
	`last_used_UTC` datetime,
	`revoked_UTC` datetime,
	`revoked_by_user_id` int,
	CONSTRAINT `gateway_tokens_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_gateway_token_prefix` UNIQUE(`token_prefix`)
);
--> statement-breakpoint
ALTER TABLE `access_logs` ADD `gateway_token_id` bigint;--> statement-breakpoint
ALTER TABLE `gateway_token_apis` ADD CONSTRAINT `fk_gateway_token_api_token` FOREIGN KEY (`token_id`) REFERENCES `gateway_tokens`(`id`) ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE `gateway_token_apis` ADD CONSTRAINT `fk_gateway_token_api_api` FOREIGN KEY (`api_id`) REFERENCES `api_definitions`(`id`) ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE `gateway_tokens` ADD CONSTRAINT `fk_gateway_token_user` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE `gateway_tokens` ADD CONSTRAINT `fk_gateway_token_org` FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE `gateway_tokens` ADD CONSTRAINT `fk_gateway_token_revoked_by` FOREIGN KEY (`revoked_by_user_id`) REFERENCES `users`(`id`) ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX `idx_gateway_token_api_api` ON `gateway_token_apis` (`api_id`);--> statement-breakpoint
CREATE INDEX `idx_gateway_token_user` ON `gateway_tokens` (`user_id`);--> statement-breakpoint
CREATE INDEX `idx_gateway_token_org` ON `gateway_tokens` (`organization_id`);--> statement-breakpoint
ALTER TABLE `access_logs` ADD CONSTRAINT `fk_access_gateway_token` FOREIGN KEY (`gateway_token_id`) REFERENCES `gateway_tokens`(`id`) ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX `idx_access_gateway_token` ON `access_logs` (`gateway_token_id`);