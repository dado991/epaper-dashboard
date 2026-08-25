CREATE TABLE `dashboard_widgets` (
	`dashboard_id` integer NOT NULL,
	`widget_id` integer NOT NULL,
	`slot_index` integer NOT NULL,
	PRIMARY KEY(`dashboard_id`, `slot_index`),
	FOREIGN KEY (`dashboard_id`) REFERENCES `dashboards`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`widget_id`) REFERENCES `widgets`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `dashboards` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`name` text NOT NULL,
	`layout_template` text NOT NULL,
	`resolution_width` integer NOT NULL,
	`resolution_height` integer NOT NULL,
	`orientation` text NOT NULL,
	`color_mode` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `devices` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`name` text NOT NULL,
	`api_key_hash` text NOT NULL,
	`resolution_width` integer NOT NULL,
	`resolution_height` integer NOT NULL,
	`orientation` text NOT NULL,
	`color_mode` text NOT NULL,
	`active_dashboard_id` integer,
	`created_at` text DEFAULT (CURRENT_TIMESTAMP) NOT NULL,
	FOREIGN KEY (`active_dashboard_id`) REFERENCES `dashboards`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `devices_api_key_hash_unique` ON `devices` (`api_key_hash`);--> statement-breakpoint
CREATE TABLE `render_cache` (
	`dashboard_id` integer PRIMARY KEY NOT NULL,
	`image_data` blob NOT NULL,
	`data_hash` text NOT NULL,
	`generated_at` text NOT NULL,
	FOREIGN KEY (`dashboard_id`) REFERENCES `dashboards`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `schedules` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`device_id` integer NOT NULL,
	`dashboard_id` integer NOT NULL,
	`days_of_week` text,
	`start_time` text,
	`end_time` text,
	`priority` integer DEFAULT 0 NOT NULL,
	`is_active` integer DEFAULT 1 NOT NULL,
	FOREIGN KEY (`device_id`) REFERENCES `devices`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`dashboard_id`) REFERENCES `dashboards`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `settings` (
	`id` integer PRIMARY KEY DEFAULT 1 NOT NULL,
	`admin_username` text NOT NULL,
	`admin_password_hash` text NOT NULL,
	`timezone` text NOT NULL,
	`unit_system` text NOT NULL,
	CONSTRAINT "settings_single_row" CHECK("settings"."id" = 1)
);
--> statement-breakpoint
CREATE TABLE `widgets` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`name` text NOT NULL,
	`type` text NOT NULL,
	`config` text NOT NULL,
	`refresh_interval_seconds` integer DEFAULT 10800 NOT NULL,
	`last_fetched_at` text,
	`last_data_json` text,
	`last_fetch_status` text
);
