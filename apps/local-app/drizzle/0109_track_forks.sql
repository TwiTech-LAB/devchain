ALTER TABLE `tracks` ADD `fork_request_id` text;--> statement-breakpoint
ALTER TABLE `tracks` ADD `fork_source_session_id` text;--> statement-breakpoint
ALTER TABLE `tracks` ADD `fork_source_agent_id` text;--> statement-breakpoint
ALTER TABLE `tracks` ADD `fork_requested_name` text;--> statement-breakpoint
ALTER TABLE `tracks` ADD `fork_requested_base_branch` text;--> statement-breakpoint
ALTER TABLE `tracks` ADD `fork_copied_agent_id` text;--> statement-breakpoint
ALTER TABLE `tracks` ADD `fork_child_session_id` text;--> statement-breakpoint
CREATE UNIQUE INDEX `tracks_project_fork_request_unique` ON `tracks` (`project_id`,`fork_request_id`);