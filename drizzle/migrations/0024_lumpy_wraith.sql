CREATE TABLE `binding_moves` (
	`id` text PRIMARY KEY NOT NULL,
	`binding_id` text NOT NULL,
	`api_key_id` text NOT NULL,
	`provider` text NOT NULL,
	`from_account_id` text NOT NULL,
	`to_account_id` text NOT NULL,
	`cause` text NOT NULL,
	`at` integer NOT NULL,
	`context_tokens` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `binding_moves_at_idx` ON `binding_moves` (`at`);--> statement-breakpoint
CREATE TABLE `conversation_bindings` (
	`id` text PRIMARY KEY NOT NULL,
	`api_key_id` text NOT NULL,
	`provider` text NOT NULL,
	`provider_account_id` text NOT NULL,
	`parent_id` text,
	`client` text NOT NULL,
	`label` text,
	`version` integer NOT NULL,
	`last_move_id` text,
	`compaction_pending` integer,
	`compaction_hash` text,
	`main_system_hash` text,
	`main_tools_hash` text,
	`first_item_hash` text,
	`context_tokens` integer DEFAULT 0 NOT NULL,
	`cached_tokens` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	`bound_at` integer NOT NULL,
	`last_seen_at` integer NOT NULL,
	`last_main_at` integer,
	FOREIGN KEY (`api_key_id`) REFERENCES `api_keys`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`provider_account_id`) REFERENCES `provider_accounts`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `conversation_bindings_account_seen_idx` ON `conversation_bindings` (`provider_account_id`,`last_seen_at`);--> statement-breakpoint
CREATE INDEX `conversation_bindings_key_provider_idx` ON `conversation_bindings` (`api_key_id`,`provider`);--> statement-breakpoint
CREATE INDEX `conversation_bindings_seen_idx` ON `conversation_bindings` (`last_seen_at`);