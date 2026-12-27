CREATE TABLE `usage_run_models` (
	`run_id` text NOT NULL,
	`observed_model` text NOT NULL,
	`model_evidence` text NOT NULL,
	`input` integer,
	`output` integer,
	`cache_read` integer,
	`cache_write` integer,
	`request_count` integer,
	`first_seen_at` text,
	`last_seen_at` text,
	`recorded_cost_usd` real,
	`native_amount` real,
	`native_unit` text,
	PRIMARY KEY(`run_id`, `observed_model`, `model_evidence`),
	FOREIGN KEY (`run_id`) REFERENCES `usage_runs`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "usage_run_models_evidence" CHECK("usage_run_models"."model_evidence" IN ('request','turn_context','run_summary','none'))
);
--> statement-breakpoint
CREATE TABLE `usage_runs` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`session_id` text NOT NULL,
	`ordinal` integer NOT NULL,
	`kind` text NOT NULL,
	`parent_session_id` text,
	`agent_id` text,
	`agent_name` text,
	`agent_role` text,
	`track_id` text,
	`provider_name` text,
	`provider_config_name` text,
	`configured_model` text,
	`configured_effort` text,
	`started_at` text NOT NULL,
	`ended_at` text,
	`end_reason` text,
	`capture_state` text DEFAULT 'open' NOT NULL,
	`limitations` text DEFAULT '[]' NOT NULL,
	`source_key` text,
	`baseline_json` text,
	`carried_json` text,
	`last_good_json` text,
	`checkpoint_json` text,
	`revision` integer DEFAULT 1 NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "usage_runs_kind" CHECK("usage_runs"."kind" IN ('launch','restore','fork','rollback','rebind','adopted')),
	CONSTRAINT "usage_runs_state" CHECK("usage_runs"."capture_state" IN ('open','final_pending','complete','partial','unavailable'))
);
--> statement-breakpoint
CREATE INDEX `usage_runs_project_updated_idx` ON `usage_runs` (`project_id`,`updated_at`);--> statement-breakpoint
CREATE INDEX `usage_runs_project_started_idx` ON `usage_runs` (`project_id`,`started_at`);--> statement-breakpoint
CREATE INDEX `usage_runs_project_session_idx` ON `usage_runs` (`project_id`,`session_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `usage_runs_session_ordinal` ON `usage_runs` (`session_id`,`ordinal`);