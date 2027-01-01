CREATE TABLE `approved_guest_email` (
	`email` text PRIMARY KEY NOT NULL,
	`note` text,
	`added_at` integer NOT NULL,
	CONSTRAINT "approved_guest_email_lowercase_check" CHECK("approved_guest_email"."email" = lower("approved_guest_email"."email"))
);
