ALTER TABLE `devices` RENAME COLUMN `api_key_hash` TO `device_token_hash`;--> statement-breakpoint
DROP INDEX IF EXISTS `devices_api_key_hash_unique`;--> statement-breakpoint
CREATE UNIQUE INDEX `devices_device_token_hash_unique` ON `devices` (`device_token_hash`);
