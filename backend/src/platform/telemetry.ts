import { Client } from 'langsmith';

// Execution metadata only: counts, timing and status. Never messages, tool arguments, owners or tokens.
export type RunMetric = {
  requestId: string, agentId: string, status: string, durationMs: number,
  modelCalls: number, toolCalls: number, toolErrors: number, inputTokens: number, outputTokens: number,
};
export type Telemetry = (metric: RunMetric) => Promise<void>;

// Copies only whitelisted fields, so extra properties on the input can never reach storage or tracing.
export function safeMetric(input: RunMetric): RunMetric {
  const count = (value: unknown) => Number.isFinite(value) && (value as number) >= 0 ? Math.round(value as number) : 0;
  return {
    requestId: String(input.requestId), agentId: String(input.agentId), status: String(input.status), durationMs: count(input.durationMs),
    modelCalls: count(input.modelCalls), toolCalls: count(input.toolCalls), toolErrors: count(input.toolErrors),
    inputTokens: count(input.inputTokens), outputTokens: count(input.outputTokens),
  };
}

// Opt-in metadata reporting to LangSmith. Raw LangChain tracing stays disabled in server.ts.
export function metadataTracer(env: Record<string, string | undefined> = process.env, client?: Pick<Client, 'createRun'>): Telemetry {
  if (env.LANGSMITH_METADATA_TRACING !== 'true') return async () => {};
  const apiKey = env.LANGSMITH_API_KEY?.trim();
  if (!apiKey && !client) throw new Error('LANGSMITH_API_KEY required when LANGSMITH_METADATA_TRACING=true');
  const reporter = client ?? new Client({ apiKey });
  const project = env.LANGSMITH_PROJECT || 'agentic-platform-metadata';
  return async metric => {
    const safe = safeMetric(metric), end = Date.now();
    await reporter.createRun({
      name: 'agent-execution-metadata', run_type: 'chain', project_name: project,
      inputs: { agent: safe.agentId }, outputs: safe, start_time: end - safe.durationMs, end_time: end,
    });
  };
}
