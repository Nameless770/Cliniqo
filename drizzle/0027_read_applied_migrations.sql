-- Lets the application role see which migrations this database has had.
--
-- Whatever publishes a release holds the application's credential and never the owner's, so
-- this is what lets it notice a database that is behind the code and stop. See
-- `scripts/migrate.js --check`.
--
-- Read only. The list is a hash and a date per migration: nothing about a patient, and
-- nothing the repository does not already show.
GRANT USAGE ON SCHEMA "drizzle" TO cliniqo_app;--> statement-breakpoint
GRANT SELECT ON "drizzle"."__drizzle_migrations" TO cliniqo_app;
