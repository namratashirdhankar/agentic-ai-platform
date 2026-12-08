# Conversation database

Application persistence uses Drizzle ORM and the typed PostgreSQL schema in
`backend/src/platform/schema.ts`. PostgreSQL runs the service; PGlite runs the
same ORM operations and migrations in tests. Conversation claims use a single
conditional update, including owner filtering and the database clock.

Run the service from the repository root (`npm start`). `ConversationStore.setup()`
applies the checked-in Drizzle migrations from `drizzle/` before serving requests.
Include that directory alongside `dist/` in deployment images. Tests may supply
an explicit migration directory as the constructor's second argument.

The initial migration also adopts the original conversation/request tables without
removing rows. It assumes those existing tables have the original schema. Its
`IF NOT EXISTS` clauses preserve existing data; the migration adds the schema's
named foreign key and owner index. Do not delete the Drizzle migration journal.
For further schema changes, update the typed schema and run `npm run db:generate`.
Generated migration SQL belongs in `drizzle/`; application code must not issue
handwritten SQL queries or create tables.
