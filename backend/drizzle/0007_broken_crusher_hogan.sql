CREATE TABLE `events` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`event_type` text NOT NULL,
	`created_at` text DEFAULT (CURRENT_TIMESTAMP) NOT NULL,
	`description` text NOT NULL,
	`device_id` integer,
	`dashboard_id` integer,
	`widget_id` integer
);
--> statement-breakpoint
CREATE INDEX `events_created_at_idx` ON `events` (`created_at`);--> statement-breakpoint
CREATE INDEX `events_device_id_idx` ON `events` (`device_id`);--> statement-breakpoint
CREATE INDEX `events_dashboard_id_idx` ON `events` (`dashboard_id`);--> statement-breakpoint
CREATE INDEX `events_widget_id_idx` ON `events` (`widget_id`);--> statement-breakpoint
CREATE INDEX `events_event_type_idx` ON `events` (`event_type`);--> statement-breakpoint
ALTER TABLE `settings` ADD `event_retention_hours` integer DEFAULT 72 NOT NULL;