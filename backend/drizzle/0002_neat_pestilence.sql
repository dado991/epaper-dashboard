ALTER TABLE `dashboards` ADD `box_border_style` text DEFAULT 'none' NOT NULL;--> statement-breakpoint
ALTER TABLE `dashboards` ADD `box_border_width` integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE `dashboards` ADD `box_border_color` text DEFAULT '#000000' NOT NULL;--> statement-breakpoint
ALTER TABLE `dashboards` ADD `box_background` text DEFAULT 'transparent' NOT NULL;