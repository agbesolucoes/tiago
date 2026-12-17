CREATE TABLE `ads_accounts` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`account_id` text NOT NULL,
	`name` text NOT NULL,
	`currency` text,
	`timezone` text,
	`account_status` integer,
	`client` text,
	`monitored` integer DEFAULT false NOT NULL,
	`cost_goal` real,
	`note` text,
	`last_error` text,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `ads_accounts_ws_account_idx` ON `ads_accounts` (`workspace_id`,`account_id`);--> statement-breakpoint
CREATE TABLE `ads_evaluations` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`report_id` text,
	`account_id` text,
	`account_name` text,
	`campaign_id` text,
	`campaign_name` text,
	`category` text NOT NULL,
	`severity` text DEFAULT 'media' NOT NULL,
	`title` text NOT NULL,
	`diagnosis` text,
	`recommendation` text,
	`metrics` text,
	`status` text DEFAULT 'pendente' NOT NULL,
	`rule_key` text,
	`source` text DEFAULT 'auto' NOT NULL,
	`first_seen` text NOT NULL,
	`last_seen` text NOT NULL,
	`occurrences` integer DEFAULT 1 NOT NULL,
	`review_date` text,
	`note` text,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`report_id`) REFERENCES `ads_reports`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `ads_evaluations_ws_idx` ON `ads_evaluations` (`workspace_id`,`status`,`last_seen`);--> statement-breakpoint
CREATE INDEX `ads_evaluations_rule_idx` ON `ads_evaluations` (`workspace_id`,`rule_key`);--> statement-breakpoint
CREATE TABLE `ads_reports` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`kind` text NOT NULL,
	`period_start` text NOT NULL,
	`period_end` text NOT NULL,
	`status` text DEFAULT 'running' NOT NULL,
	`summary` text,
	`data` text,
	`evaluations` integer DEFAULT 0 NOT NULL,
	`error` text,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `ads_reports_ws_idx` ON `ads_reports` (`workspace_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `ads_routines` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`kind` text NOT NULL,
	`active` integer DEFAULT true NOT NULL,
	`hour` integer DEFAULT 7 NOT NULL,
	`last_run_date` text,
	`last_report_id` text,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `ads_routines_ws_kind_idx` ON `ads_routines` (`workspace_id`,`kind`);--> statement-breakpoint
CREATE TABLE `ads_settings` (
	`workspace_id` text PRIMARY KEY NOT NULL,
	`token_enc` text,
	`token_hint` text,
	`token_owner` text,
	`last_error` text,
	`last_sync_at` integer,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade
);
