ALTER TABLE `byok_key` ADD `position` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
-- Existing keys keep the oldest-first order they were used in.
UPDATE `byok_key` SET `position` = (
	SELECT COUNT(*) FROM `byok_key` AS `earlier`
	WHERE `earlier`.`user_id` = `byok_key`.`user_id`
		AND (`earlier`.`created_at` < `byok_key`.`created_at`
			OR (`earlier`.`created_at` = `byok_key`.`created_at` AND `earlier`.`id` < `byok_key`.`id`))
);
