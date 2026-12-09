ALTER TABLE `usage_daily` ADD `estimated_cost_micro` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `usage_total` ADD `estimated_cost_micro` integer DEFAULT 0 NOT NULL;