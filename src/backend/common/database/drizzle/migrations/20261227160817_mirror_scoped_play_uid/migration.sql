DROP INDEX IF EXISTS `play_historical_uid_idx`;--> statement-breakpoint
CREATE UNIQUE INDEX `play_historical_mirror_uid_idx` ON `plays_historical` (`mirrorId`,`uid`);--> statement-breakpoint
CREATE UNIQUE INDEX `play_historical_component_uid_idx` ON `plays_historical` (`componentId`,`uid`) WHERE "plays_historical"."mirrorId" is null;--> statement-breakpoint
-- hand-added: mirrored plays belong to their mirror, deleting a component must not cascade to them
UPDATE `plays_historical` SET `componentId` = NULL WHERE `mirrorId` IS NOT NULL;
