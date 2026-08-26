CREATE TABLE `widget_previews` (
	`widget_id` integer PRIMARY KEY NOT NULL,
	`image_data` blob NOT NULL,
	`generated_at` text NOT NULL,
	FOREIGN KEY (`widget_id`) REFERENCES `widgets`(`id`) ON UPDATE no action ON DELETE cascade
);
