ALTER TABLE `reviews` ADD `track_id` text REFERENCES tracks(id) ON DELETE CASCADE;
--> statement-breakpoint
DROP INDEX `reviews_project_active_unique`;
--> statement-breakpoint
CREATE UNIQUE INDEX `reviews_main_active_unique` ON `reviews` (`project_id`)
  WHERE `status` != 'closed' AND `track_id` IS NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX `reviews_track_active_unique` ON `reviews` (`project_id`, `track_id`)
  WHERE `status` != 'closed' AND `track_id` IS NOT NULL;
