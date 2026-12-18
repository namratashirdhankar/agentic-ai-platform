import { pgTable, uuid, text, timestamp, jsonb, primaryKey, index, integer } from 'drizzle-orm/pg-core';

export const agentConversations = pgTable('agent_conversations', {
  id: uuid('id').primaryKey(),
  ownerId: text('owner_id').notNull(),
  agentId: text('agent_id').notNull(),
  busyUntil: timestamp('busy_until', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, table => [index('agent_conversations_owner_created_idx').on(table.ownerId, table.createdAt)]);

export const agentRequests = pgTable('agent_requests', {
  conversationId: uuid('conversation_id').notNull().references(() => agentConversations.id),
  requestId: uuid('request_id').notNull(),
  fingerprint: text('fingerprint').notNull(),
  result: jsonb('result').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, table => [primaryKey({ columns: [table.conversationId, table.requestId] })]);

// Metadata-only execution metrics; see telemetry.ts for the field whitelist.
export const agentRunMetrics = pgTable('agent_run_metrics', {
  requestId: uuid('request_id').primaryKey(),
  agentId: text('agent_id').notNull(),
  status: text('status').notNull(),
  durationMs: integer('duration_ms').notNull(),
  modelCalls: integer('model_calls').notNull(),
  toolCalls: integer('tool_calls').notNull(),
  toolErrors: integer('tool_errors').notNull(),
  inputTokens: integer('input_tokens').notNull(),
  outputTokens: integer('output_tokens').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, table => [index('agent_run_metrics_agent_created_idx').on(table.agentId, table.createdAt)]);
