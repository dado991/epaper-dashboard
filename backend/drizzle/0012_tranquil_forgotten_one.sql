CREATE TABLE `layouts` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`name` text NOT NULL,
	`builtin_key` text,
	`read_only` integer DEFAULT 0 NOT NULL,
	`base_preset_key` text NOT NULL,
	`divider_percentages` text NOT NULL
);
--> statement-breakpoint
ALTER TABLE `dashboards` ADD `layout_id` integer REFERENCES layouts(id);