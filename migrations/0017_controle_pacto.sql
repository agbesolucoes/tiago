CREATE TABLE `control_agent` (
	`workspace_id` text PRIMARY KEY NOT NULL,
	`key_hash` text,
	`key_hint` text,
	`created_by` text,
	`last_run_at` integer,
	`last_run_summary` text,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`created_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE TABLE `control_indicators` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`unit_id` text NOT NULL,
	`month` text NOT NULL,
	`expected_value` real,
	`received_value` real,
	`delinquency_value` real,
	`delinquent_students` integer,
	`risk_total` integer,
	`risk_base` integer,
	`risk_low` integer,
	`risk_high` integer,
	`risk_very_high` integer,
	`as_of` text,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`unit_id`) REFERENCES `control_units`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `control_indicators_unit_month_idx` ON `control_indicators` (`workspace_id`,`unit_id`,`month`);--> statement-breakpoint
ALTER TABLE `control_units` ADD `pacto_key` text;--> statement-breakpoint
ALTER TABLE `control_units` ADD `pacto_unit_id` integer;