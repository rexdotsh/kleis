ALTER TABLE `request_usage_buckets` ADD `cache_repaid_main_account_tokens` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `request_usage_buckets` ADD `cache_repaid_main_expired_tokens` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `request_usage_buckets` ADD `cache_repaid_main_changed_tokens` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `request_usage_buckets` ADD `cache_repaid_main_unknown_tokens` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `request_usage_buckets` ADD `cache_repaid_side_account_tokens` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `request_usage_buckets` ADD `cache_repaid_side_expired_tokens` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `request_usage_buckets` ADD `cache_repaid_side_changed_tokens` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `request_usage_buckets` ADD `cache_repaid_side_unknown_tokens` integer DEFAULT 0 NOT NULL;