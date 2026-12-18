CREATE TABLE "agent_run_metrics" (
	"request_id" uuid PRIMARY KEY NOT NULL,
	"agent_id" text NOT NULL,
	"status" text NOT NULL,
	"duration_ms" integer NOT NULL,
	"model_calls" integer NOT NULL,
	"tool_calls" integer NOT NULL,
	"tool_errors" integer NOT NULL,
	"input_tokens" integer NOT NULL,
	"output_tokens" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "agent_run_metrics_agent_created_idx" ON "agent_run_metrics" USING btree ("agent_id","created_at");