ALTER TABLE `dashboard_previews` ADD `dashboard_rev` integer DEFAULT -1 NOT NULL;--> statement-breakpoint
ALTER TABLE `dashboard_previews` DROP COLUMN `stale`;--> statement-breakpoint
ALTER TABLE `dashboards` ADD `revision` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `render_cache` ADD `dashboard_rev` integer DEFAULT -1 NOT NULL;--> statement-breakpoint
ALTER TABLE `render_cache` DROP COLUMN `stale`;