ALTER TABLE `devices` ADD `render_mode` text DEFAULT 'lazy' NOT NULL;--> statement-breakpoint
ALTER TABLE `devices` ADD `min_render_interval_seconds` integer DEFAULT 300 NOT NULL;