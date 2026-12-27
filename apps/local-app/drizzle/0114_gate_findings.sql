PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_gate_events` (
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
	`finding_id` text,
	`event` text,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "gate_events_fact_check" CHECK("__new_gate_events"."fact" IN ('request','request_epic','delivery','reply','triage','finding','finding_event')),
	CONSTRAINT "gate_events_event_check" CHECK("__new_gate_events"."event" IN ('verified','still_open','direct_planned','task_planned'))
);
--> statement-breakpoint
INSERT INTO `__new_gate_events`("id", "project_id", "recorded_at", "fact", "request_id", "ref", "kind", "mode", "request_key", "plan_label", "track_id", "epic_id", "phase_root_id", "agent_id", "agent_name", "agent_role", "session_id", "run_id", "attempt_id", "outcome", "decision", "direct_fix", "tier", "detail_json") SELECT "id", "project_id", "recorded_at", "fact", "request_id", "ref", "kind", "mode", "request_key", "plan_label", "track_id", "epic_id", "phase_root_id", "agent_id", "agent_name", "agent_role", "session_id", "run_id", "attempt_id", "outcome", "decision", "direct_fix", "tier", "detail_json" FROM `gate_events`;--> statement-breakpoint
-- The CHECK aborts the whole migration when the copy lost a row.
CREATE TABLE `__gate_events_copy_check` (`complete` integer NOT NULL CHECK(`complete` = 1));--> statement-breakpoint
INSERT INTO `__gate_events_copy_check` SELECT (SELECT count(*) FROM `__new_gate_events`) = (SELECT count(*) FROM `gate_events`);--> statement-breakpoint
DROP TABLE `__gate_events_copy_check`;--> statement-breakpoint
DROP TABLE `gate_events`;--> statement-breakpoint
ALTER TABLE `__new_gate_events` RENAME TO `gate_events`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE UNIQUE INDEX `gate_events_project_key_idx` ON `gate_events` (`project_id`,`agent_id`,`request_key`) WHERE "gate_events"."fact" = 'request';--> statement-breakpoint
CREATE UNIQUE INDEX `gate_events_project_ref_idx` ON `gate_events` (`project_id`,`ref`) WHERE "gate_events"."fact" = 'request';--> statement-breakpoint
CREATE UNIQUE INDEX `gate_events_project_membership_idx` ON `gate_events` (`project_id`,`request_id`,`epic_id`) WHERE "gate_events"."fact" = 'request_epic';--> statement-breakpoint
CREATE UNIQUE INDEX `gate_events_project_reply_idx` ON `gate_events` (`project_id`,`request_id`,`agent_id`) WHERE "gate_events"."fact" = 'reply';--> statement-breakpoint
CREATE UNIQUE INDEX `gate_events_project_finding_idx` ON `gate_events` (`project_id`,`request_id`,`ref`) WHERE "gate_events"."fact" = 'finding';--> statement-breakpoint
CREATE UNIQUE INDEX `gate_events_project_finding_request_event_idx` ON `gate_events` (`project_id`,`finding_id`,`event`,`request_id`) WHERE "gate_events"."fact" = 'finding_event' AND "gate_events"."request_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `gate_events_project_finding_epic_event_idx` ON `gate_events` (`project_id`,`finding_id`,`event`,`epic_id`) WHERE "gate_events"."fact" = 'finding_event' AND "gate_events"."request_id" IS NULL;--> statement-breakpoint
CREATE INDEX `gate_events_project_recorded_idx` ON `gate_events` (`project_id`,`recorded_at`);--> statement-breakpoint
CREATE INDEX `gate_events_project_phase_idx` ON `gate_events` (`project_id`,`phase_root_id`);--> statement-breakpoint
CREATE INDEX `gate_events_project_epic_idx` ON `gate_events` (`project_id`,`epic_id`);--> statement-breakpoint
CREATE INDEX `gate_events_project_request_idx` ON `gate_events` (`project_id`,`request_id`);