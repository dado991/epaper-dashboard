-- Phase 2 (device-profile-rendering): multi-page devices.
--
-- Structure (drizzle-kit generated):
--   * NEW  `device_pages(id, device_id, page_order, default_dashboard_id NOT NULL,
--          UNIQUE(device_id, page_order))`
--   * `schedules.device_id` -> `schedules.page_id` (FK -> device_pages.id)
--   * `devices.active_dashboard_id` dropped
--
-- Data preservation (Req 2.5) — hand-authored because drizzle-kit's table-rebuild
-- copy cannot express the cross-table derivation this needs:
--   1. Create a page 0 for each existing device, defaulting to that device's old
--      `active_dashboard_id`.
--   2. For a device whose `active_dashboard_id` is NULL but which HAS schedules,
--      still create page 0 (its schedules must be re-parented somewhere) using the
--      dashboard of its lowest-id schedule as page 0's default. This keeps
--      `default_dashboard_id` NOT NULL satisfied while preserving the schedule.
--   3. A device with neither a default dashboard NOR any schedule gets NO page 0
--      here (there is nothing to preserve, and NOT NULL forbids a null default);
--      the devices/pages CRUD layer (task 11) backfills page 0 on next edit.
--   4. Re-parent every existing schedule to its device's page-0 id.
--
-- Ordering matters: the device_pages rows MUST be populated from
-- `devices.active_dashboard_id` BEFORE the `devices` table is rebuilt (the rebuild
-- drops that column), and the schedules `page_id` MUST be derived from the old
-- `schedules.device_id` during the schedules rebuild.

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
-- Data step 1: page 0 for devices that have a default dashboard.
INSERT INTO `device_pages` (`device_id`, `page_order`, `default_dashboard_id`)
SELECT `id`, 0, `active_dashboard_id`
FROM `devices`
WHERE `active_dashboard_id` IS NOT NULL;--> statement-breakpoint
-- Data step 2: page 0 for devices with NO default but WITH schedules — use the
-- lowest-id schedule's dashboard as the page-0 default so the schedule can be
-- re-parented while keeping default_dashboard_id NOT NULL.
INSERT INTO `device_pages` (`device_id`, `page_order`, `default_dashboard_id`)
SELECT d.`id`, 0, (
	SELECT s.`dashboard_id` FROM `schedules` s
	WHERE s.`device_id` = d.`id`
	ORDER BY s.`id` ASC
	LIMIT 1
)
FROM `devices` d
WHERE d.`active_dashboard_id` IS NULL
	AND EXISTS (SELECT 1 FROM `schedules` s2 WHERE s2.`device_id` = d.`id`);--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_devices` (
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
	`created_at` text DEFAULT (CURRENT_TIMESTAMP) NOT NULL
);
--> statement-breakpoint
INSERT INTO `__new_devices`("id", "name", "device_token_hash", "resolution_width", "resolution_height", "orientation", "color_model", "conversion_algorithm", "conversion_threshold", "image_format", "screen_type", "created_at") SELECT "id", "name", "device_token_hash", "resolution_width", "resolution_height", "orientation", "color_model", "conversion_algorithm", "conversion_threshold", "image_format", "screen_type", "created_at" FROM `devices`;--> statement-breakpoint
DROP TABLE `devices`;--> statement-breakpoint
ALTER TABLE `__new_devices` RENAME TO `devices`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE UNIQUE INDEX `devices_device_token_hash_unique` ON `devices` (`device_token_hash`);--> statement-breakpoint
CREATE TABLE `__new_schedules` (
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
-- Re-parent: derive page_id from the device's page-0 row via the OLD schedules.device_id.
INSERT INTO `__new_schedules`("id", "page_id", "dashboard_id", "days_of_week", "start_time", "end_time", "priority", "is_active")
SELECT
	s.`id`,
	(SELECT dp.`id` FROM `device_pages` dp WHERE dp.`device_id` = s.`device_id` AND dp.`page_order` = 0),
	s.`dashboard_id`,
	s.`days_of_week`,
	s.`start_time`,
	s.`end_time`,
	s.`priority`,
	s.`is_active`
FROM `schedules` s;--> statement-breakpoint
DROP TABLE `schedules`;--> statement-breakpoint
ALTER TABLE `__new_schedules` RENAME TO `schedules`;
