PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_reauth_links` (
	`id` text PRIMARY KEY NOT NULL,
	`provider_account_id` text,
	`token_hash` text NOT NULL,
	`oauth_state` text,
	`failed_attempts` integer DEFAULT 0 NOT NULL,
	`expires_at` integer NOT NULL,
	`used_at` integer,
	`revoked_at` integer,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`provider_account_id`) REFERENCES `provider_accounts`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `__new_reauth_links`("id", "provider_account_id", "token_hash", "oauth_state", "failed_attempts", "expires_at", "used_at", "revoked_at", "created_at") SELECT "id", "provider_account_id", "token_hash", "oauth_state", "failed_attempts", "expires_at", "used_at", "revoked_at", "created_at" FROM `reauth_links`;--> statement-breakpoint
DROP TABLE `reauth_links`;--> statement-breakpoint
ALTER TABLE `__new_reauth_links` RENAME TO `reauth_links`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE UNIQUE INDEX `reauth_links_token_hash_unique` ON `reauth_links` (`token_hash`);--> statement-breakpoint
CREATE UNIQUE INDEX `reauth_links_open_unique` ON `reauth_links` (`provider_account_id`) WHERE "reauth_links"."used_at" is null and "reauth_links"."revoked_at" is null;