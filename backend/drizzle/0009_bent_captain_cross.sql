PRAGMA foreign_keys=OFF;--> statement-breakpoint
DROP TABLE `render_cache`;--> statement-breakpoint
CREATE TABLE `render_cache` (
	`dashboard_id` integer NOT NULL,
	`device_id` integer NOT NULL,
	`image_data` blob NOT NULL,
	`data_hash` text NOT NULL,
	`generated_at` text NOT NULL,
	PRIMARY KEY(`dashboard_id`, `device_id`),
	FOREIGN KEY (`dashboard_id`) REFERENCES `dashboards`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`device_id`) REFERENCES `devices`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
ALTER TABLE `devices` ADD `color_model` text DEFAULT '1bit-mono' NOT NULL;--> statement-breakpoint
ALTER TABLE `devices` ADD `conversion_algorithm` text DEFAULT 'dither' NOT NULL;--> statement-breakpoint
ALTER TABLE `devices` ADD `conversion_threshold` integer DEFAULT 128 NOT NULL;--> statement-breakpoint
ALTER TABLE `devices` ADD `image_format` text DEFAULT 'png' NOT NULL;--> statement-breakpoint
ALTER TABLE `devices` ADD `screen_type` text;--> statement-breakpoint
ALTER TABLE `devices` DROP COLUMN `color_mode`;--> statement-breakpoint
ALTER TABLE `dashboards` DROP COLUMN `resolution_width`;--> statement-breakpoint
ALTER TABLE `dashboards` DROP COLUMN `resolution_height`;--> statement-breakpoint
ALTER TABLE `dashboards` DROP COLUMN `color_mode`;
