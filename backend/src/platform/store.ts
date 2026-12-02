import type { RunMetric } from './telemetry.js';
import { randomUUID } from 'node:crypto';
export interface Database { query(sql:string,values?:any[]):Promise<{rows:any[]}> }
export class ConversationStore {
  constructor(private db:Database){}
  async setup() {
    await this.db.query('CREATE TABLE IF NOT EXISTS agent_run_metrics(request_id UUID PRIMARY KEY, metric JSONB NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now())');
    await this.db.query(`CREATE TABLE IF NOT EXISTS agent_conversations (
      id UUID PRIMARY KEY, owner_id TEXT NOT NULL, agent_id TEXT NOT NULL,
      busy_until TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT now());`);
    await this.db.query(`CREATE TABLE IF NOT EXISTS agent_requests (
      conversation_id UUID NOT NULL REFERENCES agent_conversations(id),
      request_id UUID NOT NULL, fingerprint TEXT NOT NULL, result JSONB NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY(conversation_id,request_id));`);
  }
  async recordMetric(metric:RunMetric){
    await this.db.query('INSERT INTO agent_run_metrics(request_id,metric) VALUES ($1,$2) ON CONFLICT(request_id) DO NOTHING',[metric.requestId,JSON.stringify(metric)]);
  }
  async create(owner:string,agent:string){
    return (await this.db.query('INSERT INTO agent_conversations(id,owner_id,agent_id) VALUES ($1,$2,$3) RETURNING id,agent_id,created_at',[randomUUID(),owner,agent])).rows[0];
  }
  async list(owner:string){return (await this.db.query('SELECT id,agent_id,created_at FROM agent_conversations WHERE owner_id=$1 ORDER BY created_at DESC LIMIT 100',[owner])).rows;}
  async get(owner:string,id:string){return (await this.db.query('SELECT id,agent_id FROM agent_conversations WHERE id=$1 AND owner_id=$2',[id,owner])).rows[0];}
  async claim(owner:string,id:string){return (await this.db.query("UPDATE agent_conversations SET busy_until=now()+interval '15 minutes' WHERE id=$1 AND owner_id=$2 AND (busy_until IS NULL OR busy_until<now()) RETURNING id",[id,owner])).rows.length>0;}
  async release(owner:string,id:string){await this.db.query('UPDATE agent_conversations SET busy_until=NULL WHERE id=$1 AND owner_id=$2',[id,owner]);}
  async cached(id:string,requestId:string){return (await this.db.query('SELECT fingerprint,result FROM agent_requests WHERE conversation_id=$1 AND request_id=$2',[id,requestId])).rows[0];}
  async save(id:string,requestId:string,fingerprint:string,result:unknown){await this.db.query('INSERT INTO agent_requests(conversation_id,request_id,fingerprint,result) VALUES ($1,$2,$3,$4)',[id,requestId,fingerprint,JSON.stringify(result)]);}
}
