CREATE TABLE `work_events` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`source_event_id` text NOT NULL,
	`recorded_at` text NOT NULL,
	`occurred_at` text NOT NULL,
	`fact` text NOT NULL,
	`epic_id` text NOT NULL,
	`parent_epic_id` text,
	`root_epic_id` text NOT NULL,
	`root_kind` text,
	`remediates_epic_id` text,
	`remediates_task_id` text,
	`track_id` text,
	`actor_type` text,
	`actor_agent_id` text,
	`actor_session_id` text,
	`actor_run_id` text,
	`actor_name` text,
	`actor_role` text,
	`actor_provider` text,
	`actor_model` text,
	`from_status_id` text,
	`from_status_label` text,
	`to_status_id` text,
	`to_status_label` text,
	`from_agent_id` text,
	`from_agent_name` text,
	`from_agent_role` text,
	`from_agent_provider` text,
	`from_agent_model` text,
	`to_agent_id` text,
	`to_agent_name` text,
	`to_agent_role` text,
	`to_agent_provider` text,
	`to_agent_model` text,
	`detail_json` text,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `work_events_source_event_id_unique` ON `work_events` (`source_event_id`);--> statement-breakpoint
CREATE INDEX `work_events_project_recorded_idx` ON `work_events` (`project_id`,`recorded_at`);--> statement-breakpoint
CREATE INDEX `work_events_project_root_idx` ON `work_events` (`project_id`,`root_epic_id`);--> statement-breakpoint
CREATE INDEX `work_events_project_epic_idx` ON `work_events` (`project_id`,`epic_id`);--> statement-breakpoint
CREATE INDEX `work_events_project_remediates_idx` ON `work_events` (`project_id`,`remediates_epic_id`);--> statement-breakpoint
ALTER TABLE `epics` ADD `kind` text CONSTRAINT "epics_kind_check" CHECK("kind" IS NULL OR "kind" IN ('phase', 'remediation', 'backlog', 'general'));--> statement-breakpoint
ALTER TABLE `epics` ADD `remediates_epic_id` text;--> statement-breakpoint
ALTER TABLE `epics` ADD `remediates_task_id` text;