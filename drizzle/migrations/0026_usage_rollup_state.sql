CREATE TABLE `usage_rollup_state` (
	`id` text PRIMARY KEY NOT NULL,
	`recomputed_through` integer NOT NULL,
	`completed_at` integer
);
