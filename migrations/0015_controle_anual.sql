CREATE TABLE `control_daily` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`unit_id` text NOT NULL,
	`date` text NOT NULL,
	`students` integer,
	`enroll_annual` integer,
	`enroll_recurring` integer,
	`enroll_monthly` integer,
	`cancellations` integer,
	`plans_revenue` real,
	`totalpass_visits` integer,
	`totalpass_value` real,
	`wellhub_visits` integer,
	`wellhub_value` real,
	`other_revenue` real,
	`expenses` real,
	`note` text,
	`updated_by` text,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`unit_id`) REFERENCES `control_units`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`updated_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `control_daily_unit_date_idx` ON `control_daily` (`workspace_id`,`unit_id`,`date`);--> statement-breakpoint
CREATE INDEX `control_daily_ws_date_idx` ON `control_daily` (`workspace_id`,`date`);--> statement-breakpoint
CREATE TABLE `control_monthly` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`unit_id` text NOT NULL,
	`month` text NOT NULL,
	`students` integer,
	`enroll_annual` integer,
	`enroll_recurring` integer,
	`enroll_monthly` integer,
	`cancellations` integer,
	`plans_revenue` real,
	`totalpass_visits` integer,
	`totalpass_value` real,
	`wellhub_visits` integer,
	`wellhub_value` real,
	`other_revenue` real,
	`expenses` real,
	`note` text,
	`updated_by` text,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`unit_id`) REFERENCES `control_units`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`updated_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `control_monthly_unit_month_idx` ON `control_monthly` (`workspace_id`,`unit_id`,`month`);--> statement-breakpoint
CREATE TABLE `control_units` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`name` text NOT NULL,
	`active` integer DEFAULT true NOT NULL,
	`partners` integer DEFAULT true NOT NULL,
	`revenue_goal` real,
	`enrollment_goal` integer,
	`students_goal` integer,
	`note` text,
	`position` real DEFAULT 0 NOT NULL,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `control_units_ws_idx` ON `control_units` (`workspace_id`,`position`);