ALTER TABLE `reauth_links` ADD `provider` text;--> statement-breakpoint
ALTER TABLE `reauth_links` ADD `label` text;--> statement-breakpoint
ALTER TABLE `reauth_links` ADD `polling_until` integer;--> statement-breakpoint
ALTER TABLE `reauth_links` ADD `last_error` text;