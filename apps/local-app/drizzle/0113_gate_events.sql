CREATE TABLE `gate_events` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`recorded_at` text NOT NULL,
	`fact` text NOT NULL,
	`request_id` text,
	`ref` text,
	`kind` text,
	`mode` text,
	`request_key` text,
	`plan_label` text,
	`track_id` text,
	`epic_id` text,
	`phase_root_id` text,
	`agent_id` text,
	`agent_name` text,
	`agent_role` text,
	`session_id` text,
	`run_id` text,
	`attempt_id` text,
	`outcome` text,
	`decision` text,
	`direct_fix` integer,
	`tier` text,
	`detail_json` text,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "gate_events_fact_check" CHECK("gate_events"."fact" IN ('request','request_epic','delivery','reply','triage'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `gate_events_project_key_idx` ON `gate_events` (`project_id`,`agent_id`,`request_key`) WHERE "gate_events"."fact" = 'request';--> statement-breakpoint
CREATE UNIQUE INDEX `gate_events_project_ref_idx` ON `gate_events` (`project_id`,`ref`) WHERE "gate_events"."fact" = 'request';--> statement-breakpoint
CREATE UNIQUE INDEX `gate_events_project_membership_idx` ON `gate_events` (`project_id`,`request_id`,`epic_id`) WHERE "gate_events"."fact" = 'request_epic';--> statement-breakpoint
CREATE UNIQUE INDEX `gate_events_project_reply_idx` ON `gate_events` (`project_id`,`request_id`,`agent_id`) WHERE "gate_events"."fact" = 'reply';--> statement-breakpoint
CREATE INDEX `gate_events_project_recorded_idx` ON `gate_events` (`project_id`,`recorded_at`);--> statement-breakpoint
CREATE INDEX `gate_events_project_phase_idx` ON `gate_events` (`project_id`,`phase_root_id`);--> statement-breakpoint
CREATE INDEX `gate_events_project_epic_idx` ON `gate_events` (`project_id`,`epic_id`);--> statement-breakpoint
CREATE INDEX `gate_events_project_request_idx` ON `gate_events` (`project_id`,`request_id`);