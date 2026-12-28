CREATE TABLE `capacity_samples` (
	`provider_account_id` text NOT NULL,
	`account_identity` text NOT NULL,
	`bucket_start` integer NOT NULL,
	`observed_at` integer NOT NULL,
	`windows` text NOT NULL,
	PRIMARY KEY(`provider_account_id`, `account_identity`, `bucket_start`),
	FOREIGN KEY (`provider_account_id`) REFERENCES `provider_accounts`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `capacity_samples_expiry_idx` ON `capacity_samples` (`bucket_start`);