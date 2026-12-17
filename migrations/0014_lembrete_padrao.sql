ALTER TABLE `calendars` ADD `default_reminder_minutes` integer;--> statement-breakpoint
-- Força um sync completo: os eventos do Google com "lembrete padrão" passam a ter lembrete.
UPDATE `calendars` SET `sync_token` = NULL;
