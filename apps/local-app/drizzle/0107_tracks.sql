CREATE TABLE `tracks` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`name` text NOT NULL,
	`slug` text NOT NULL,
	`branch` text NOT NULL,
	`base_branch` text NOT NULL,
	`base_sha` text NOT NULL,
	`status` text NOT NULL,
	`owner_agent_id` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`owner_agent_id`) REFERENCES `agents`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "tracks_status_check" CHECK("tracks"."status" IN ('creating', 'active', 'removing', 'failed'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `tracks_project_slug_unique` ON `tracks` (`project_id`,"slug" COLLATE NOCASE);--> statement-breakpoint
DROP INDEX `teams_project_name_unique`;--> statement-breakpoint
ALTER TABLE `teams` ADD `track_id` text REFERENCES tracks(id) ON DELETE CASCADE;--> statement-breakpoint
CREATE UNIQUE INDEX `teams_main_name_unique` ON `teams` (`project_id`,"name" COLLATE NOCASE) WHERE "teams"."track_id" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `teams_track_name_unique` ON `teams` (`project_id`,`track_id`,"name" COLLATE NOCASE) WHERE "teams"."track_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE `agents` ADD `track_id` text REFERENCES tracks(id);--> statement-breakpoint
ALTER TABLE `epics` ADD `track_id` text REFERENCES tracks(id) ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE `worktrees` ADD `track_id` text REFERENCES tracks(id) ON DELETE SET NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `worktrees_track_unique` ON `worktrees` (`track_id`) WHERE "worktrees"."track_id" IS NOT NULL;
