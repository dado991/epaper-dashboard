ALTER TABLE `widgets` ADD `last_success_at` text;--> statement-breakpoint
ALTER TABLE `widgets` ADD `next_retry_at` text;--> statement-breakpoint
ALTER TABLE `widgets` ADD `fetch_error_count` integer DEFAULT 0 NOT NULL;