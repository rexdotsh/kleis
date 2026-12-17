CREATE TABLE `routing_settings` (
	`provider` text PRIMARY KEY NOT NULL,
	`pooling` integer DEFAULT true NOT NULL,
	`force_primary` integer DEFAULT false NOT NULL,
	`failover` integer,
	`updated_at` integer NOT NULL
);
