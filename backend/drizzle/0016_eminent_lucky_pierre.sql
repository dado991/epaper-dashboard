PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_widgets` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`name` text NOT NULL,
	`type` text NOT NULL,
	`config` text NOT NULL,
	`min_fetch_interval_seconds` integer DEFAULT 900 NOT NULL,
	`last_fetched_at` text,
	`last_data_json` text,
	`last_fetch_status` text,
	`last_success_at` text,
	`next_retry_at` text,
	`fetch_error_count` integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
INSERT INTO `__new_widgets`("id", "name", "type", "config", "min_fetch_interval_seconds", "last_fetched_at", "last_data_json", "last_fetch_status", "last_success_at", "next_retry_at", "fetch_error_count") SELECT "id", "name", "type", "config", "min_fetch_interval_seconds", "last_fetched_at", "last_data_json", "last_fetch_status", "last_success_at", "next_retry_at", "fetch_error_count" FROM `widgets`;--> statement-breakpoint
DROP TABLE `widgets`;--> statement-breakpoint
ALTER TABLE `__new_widgets` RENAME TO `widgets`;--> statement-breakpoint
PRAGMA foreign_keys=ON;