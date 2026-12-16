CREATE TABLE `seo_audits` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`user_id` text,
	`url` text NOT NULL,
	`title` text,
	`status` text DEFAULT 'collecting' NOT NULL,
	`evidence` text,
	`report` text,
	`score` real,
	`scores` text,
	`error` text,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `seo_audits_ws_idx` ON `seo_audits` (`workspace_id`,`created_at`);