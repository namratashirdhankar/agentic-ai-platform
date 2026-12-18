import { randomUUID } from 'node:crypto';
import { and, desc, eq, isNull, or, sql } from 'drizzle-orm';
import { drizzle as postgres } from 'drizzle-orm/node-postgres';
import { drizzle as embedded } from 'drizzle-orm/pglite';
import { migrate as migratePostgres } from 'drizzle-orm/node-postgres/migrator';
import { migrate as migrateEmbedded } from 'drizzle-orm/pglite/migrator';
import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core';
import { PGlite } from '@electric-sql/pglite';
import type { Pool } from 'pg';
import { resolve } from 'node:path';
import { agentConversations, agentRequests, agentRunMetrics } from './schema.js';
import { safeMetric, type RunMetric } from './telemetry.js';

export class ConversationStore {
  private readonly db: PgDatabase<PgQueryResultHKT>;
  private readonly migrate: () => Promise<void>;

  constructor(client: Pool | PGlite, migrationsFolder = resolve('drizzle')) {
    if (client instanceof PGlite) {
      const db = embedded(client);
      this.db = db;
      this.migrate = () => migrateEmbedded(db, { migrationsFolder });
    } else {
      const db = postgres(client);
      this.db = db;
      this.migrate = () => migratePostgres(db, { migrationsFolder });
    }
  }

  async setup() { await this.migrate(); }
  async create(owner: string, agent: string) {
    const [row] = await this.db.insert(agentConversations).values({ id: randomUUID(), ownerId: owner, agentId: agent }).returning({ id: agentConversations.id, agent_id: agentConversations.agentId, created_at: agentConversations.createdAt });
    return row;
  }
  async list(owner: string) {
    return this.db.select({ id: agentConversations.id, agent_id: agentConversations.agentId, created_at: agentConversations.createdAt }).from(agentConversations).where(eq(agentConversations.ownerId, owner)).orderBy(desc(agentConversations.createdAt)).limit(100);
  }
  async get(owner: string, id: string) {
    const [row] = await this.db.select({ id: agentConversations.id, agent_id: agentConversations.agentId }).from(agentConversations).where(and(eq(agentConversations.id, id), eq(agentConversations.ownerId, owner))).limit(1);
    return row;
  }
  async claim(owner: string, id: string) {
    const rows = await this.db.update(agentConversations).set({ busyUntil: sql`now() + interval '15 minutes'` }).where(and(eq(agentConversations.id, id), eq(agentConversations.ownerId, owner), or(isNull(agentConversations.busyUntil), sql`${agentConversations.busyUntil} < now()`))).returning({ id: agentConversations.id });
    return rows.length > 0;
  }
  async release(owner: string, id: string) {
    await this.db.update(agentConversations).set({ busyUntil: null }).where(and(eq(agentConversations.id, id), eq(agentConversations.ownerId, owner)));
  }
  async cached(id: string, requestId: string) {
    const [row] = await this.db.select({ fingerprint: agentRequests.fingerprint, result: agentRequests.result }).from(agentRequests).where(and(eq(agentRequests.conversationId, id), eq(agentRequests.requestId, requestId))).limit(1);
    return row;
  }
  async save(id: string, requestId: string, fingerprint: string, result: unknown) {
    await this.db.insert(agentRequests).values({ conversationId: id, requestId, fingerprint, result });
  }
  async recordMetric(metric: RunMetric) {
    await this.db.insert(agentRunMetrics).values(safeMetric(metric)).onConflictDoNothing();
  }
  async metrics(requestId: string) {
    const [row] = await this.db.select().from(agentRunMetrics).where(eq(agentRunMetrics.requestId, requestId)).limit(1);
    return row;
  }
}
