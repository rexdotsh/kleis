ALTER TABLE `provider_accounts` ADD `auto_use_resets` integer DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX `provider_accounts_auto_resets_idx` ON `provider_accounts` (`enabled`) WHERE "provider_accounts"."auto_use_resets" = 1;--> statement-breakpoint
CREATE INDEX `reset_spends_account_idx` ON `reset_spends` (`provider_account_id`,`updated_at`);