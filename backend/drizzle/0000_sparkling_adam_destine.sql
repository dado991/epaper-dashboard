CREATE TABLE `app_config` (
	`key` text PRIMARY KEY NOT NULL,
	`value` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `dashboard_previews` (
	`dashboard_id` integer PRIMARY KEY NOT NULL,
	`image_data` blob NOT NULL,
	`generated_at` text NOT NULL,
	FOREIGN KEY (`dashboard_id`) REFERENCES `dashboards`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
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
	`orientation` text NOT NULL,
	`box_border_style` text DEFAULT 'none' NOT NULL,
	`box_border_width` integer DEFAULT 1 NOT NULL,
	`box_border_color` text DEFAULT '#000000' NOT NULL,
	`box_background` text DEFAULT 'transparent' NOT NULL,
	`refresh_interval_seconds` integer DEFAULT 10800 NOT NULL,
	`layout_id` integer,
	FOREIGN KEY (`layout_id`) REFERENCES `layouts`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `device_pages` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`device_id` integer NOT NULL,
	`page_order` integer NOT NULL,
	`default_dashboard_id` integer NOT NULL,
	FOREIGN KEY (`device_id`) REFERENCES `devices`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`default_dashboard_id`) REFERENCES `dashboards`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `device_pages_device_id_page_order_unique` ON `device_pages` (`device_id`,`page_order`);--> statement-breakpoint
CREATE TABLE `devices` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`name` text NOT NULL,
	`device_token_hash` text NOT NULL,
	`resolution_width` integer NOT NULL,
	`resolution_height` integer NOT NULL,
	`orientation` text NOT NULL,
	`color_model` text DEFAULT '1bit-mono' NOT NULL,
	`conversion_algorithm` text DEFAULT 'dither' NOT NULL,
	`conversion_threshold` integer DEFAULT 128 NOT NULL,
	`image_format` text DEFAULT 'png' NOT NULL,
	`screen_type` text,
	`render_mode` text DEFAULT 'lazy' NOT NULL,
	`min_render_interval_seconds` integer DEFAULT 300 NOT NULL,
	`created_at` text DEFAULT (CURRENT_TIMESTAMP) NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `devices_device_token_hash_unique` ON `devices` (`device_token_hash`);--> statement-breakpoint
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
CREATE TABLE `layouts` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`name` text NOT NULL,
	`builtin_key` text,
	`read_only` integer DEFAULT 0 NOT NULL,
	`base_preset_key` text NOT NULL,
	`divider_percentages` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `render_cache` (
	`dashboard_id` integer NOT NULL,
	`device_id` integer NOT NULL,
	`image_data` blob NOT NULL,
	`data_hash` text NOT NULL,
	`generated_at` text NOT NULL,
	`fingerprint` text,
	`checked_at` text,
	`stale` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`dashboard_id`, `device_id`),
	FOREIGN KEY (`dashboard_id`) REFERENCES `dashboards`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`device_id`) REFERENCES `devices`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `schedules` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`page_id` integer NOT NULL,
	`dashboard_id` integer NOT NULL,
	`days_of_week` text,
	`start_time` text,
	`end_time` text,
	`priority` integer DEFAULT 0 NOT NULL,
	`is_active` integer DEFAULT 1 NOT NULL,
	FOREIGN KEY (`page_id`) REFERENCES `device_pages`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`dashboard_id`) REFERENCES `dashboards`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `settings` (
	`id` integer PRIMARY KEY DEFAULT 1 NOT NULL,
	`admin_username` text NOT NULL,
	`admin_password_hash` text NOT NULL,
	`timezone` text NOT NULL,
	`unit_system` text NOT NULL,
	`language` text DEFAULT 'en' NOT NULL,
	`locale` text DEFAULT 'en' NOT NULL,
	`theme` text DEFAULT 'light' NOT NULL,
	`event_retention_hours` integer DEFAULT 72 NOT NULL,
	CONSTRAINT "settings_single_row" CHECK("settings"."id" = 1)
);
--> statement-breakpoint
CREATE TABLE `widget_previews` (
	`widget_id` integer PRIMARY KEY NOT NULL,
	`image_data` blob NOT NULL,
	`generated_at` text NOT NULL,
	FOREIGN KEY (`widget_id`) REFERENCES `widgets`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `widgets` (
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
