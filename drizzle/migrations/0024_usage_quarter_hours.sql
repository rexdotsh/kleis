CREATE TABLE `usage_quarter_hours` (
	`bucket_start` integer NOT NULL,
	`api_key_id` text NOT NULL,
	`provider_account_id` text NOT NULL,
	`provider` text NOT NULL,
	`endpoint` text NOT NULL,
	`model` text DEFAULT '' NOT NULL,
	`request_count` integer DEFAULT 0 NOT NULL,
	`success_count` integer DEFAULT 0 NOT NULL,
	`client_error_count` integer DEFAULT 0 NOT NULL,
	`server_error_count` integer DEFAULT 0 NOT NULL,
	`auth_error_count` integer DEFAULT 0 NOT NULL,
	`rate_limit_count` integer DEFAULT 0 NOT NULL,
	`proxy_error_count` integer DEFAULT 0 NOT NULL,
	`upstream_error_count` integer DEFAULT 0 NOT NULL,
	`total_latency_ms` integer DEFAULT 0 NOT NULL,
	`max_latency_ms` integer DEFAULT 0 NOT NULL,
	`input_tokens` integer DEFAULT 0 NOT NULL,
	`output_tokens` integer DEFAULT 0 NOT NULL,
	`cache_read_tokens` integer DEFAULT 0 NOT NULL,
	`cache_write_tokens` integer DEFAULT 0 NOT NULL,
	`cache_repaid_tokens` integer DEFAULT 0 NOT NULL,
	`cache_repaid_main_account_tokens` integer DEFAULT 0 NOT NULL,
	`cache_repaid_main_expired_tokens` integer DEFAULT 0 NOT NULL,
	`cache_repaid_main_changed_tokens` integer DEFAULT 0 NOT NULL,
	`cache_repaid_main_unknown_tokens` integer DEFAULT 0 NOT NULL,
	`cache_repaid_side_account_tokens` integer DEFAULT 0 NOT NULL,
	`cache_repaid_side_expired_tokens` integer DEFAULT 0 NOT NULL,
	`cache_repaid_side_changed_tokens` integer DEFAULT 0 NOT NULL,
	`cache_repaid_side_unknown_tokens` integer DEFAULT 0 NOT NULL,
	`last_request_at` integer NOT NULL,
	`input_total_tokens` integer DEFAULT 0 NOT NULL,
	`reasoning_tokens` integer DEFAULT 0 NOT NULL,
	`total_tokens` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`bucket_start`, `api_key_id`, `provider_account_id`, `provider`, `endpoint`, `model`),
	FOREIGN KEY (`api_key_id`) REFERENCES `api_keys`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `usage_quarter_hours_key_bucket_idx` ON `usage_quarter_hours` (`api_key_id`,`bucket_start`);--> statement-breakpoint
CREATE INDEX `usage_quarter_hours_account_bucket_idx` ON `usage_quarter_hours` (`provider_account_id`,`bucket_start`);--> statement-breakpoint
ALTER TABLE `request_usage_buckets` ADD `rolled_up_amount` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX `request_usage_buckets_not_rolled_up_idx` ON `request_usage_buckets` (`bucket_start`) WHERE "request_usage_buckets"."rolled_up_amount" <> "request_usage_buckets"."request_count" + "request_usage_buckets"."input_tokens" + "request_usage_buckets"."output_tokens" + "request_usage_buckets"."cache_read_tokens" + "request_usage_buckets"."cache_write_tokens";