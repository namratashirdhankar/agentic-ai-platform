import test from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { tool } from '@langchain/core/tools';
import { convertToOpenAITool } from '@langchain/core/utils/function_calling';
import { ChatGoogleGenerativeAI } from '@langchain/google-genai';
import { ChatOpenAI } from '@langchain/openai';
import { medicalTools } from '../src/agents/medical/tools.js';
import { DocumentClient } from '../src/platform/client.js';

// The placeholder checks are refinements, so the JSON schema the model sees must stay exactly the one before they were added.
const id = z.string().uuid();
const nullable = z.string().trim().min(1).max(2000).nullable().optional();
const medicine = z.object({ name: z.string().trim().min(1).max(2000), dosage: nullable, frequency: nullable, duration: nullable, instructions: nullable }).strict();
const prescription = z.object({ documentId: id, prescriptionDate: z.string().date().nullable().optional(), doctorName: nullable, diagnosis: nullable, notes: nullable,
  medicines: z.array(medicine).min(1).max(100), verificationStatus: z.enum(['pending', 'verified', 'rejected']).optional() }).strict();
const unrefined: Record<string, z.ZodType> = {
  create_prescription: prescription,
  update_prescription: prescription.omit({ documentId: true }).partial().extend({ id, version: z.number().int().positive() }).strict(),
};
const tools = medicalTools(new DocumentClient('http://service/api/v1/', 'secret'));
const gemini = () => new ChatGoogleGenerativeAI({ apiKey: 'k', model: 'gemini-2.5-flash' }) as any;

for (const name of Object.keys(unrefined)) {
  const current = tools.find(t => t.name === name)!;
  const plain = tool(async () => '', { name, description: current.description, schema: unrefined[name] as any });
  test(`${name}: model-facing JSON schema is unchanged by the placeholder checks (OpenAI and Gemini)`, () => {
    assert.deepEqual(convertToOpenAITool(current as any), convertToOpenAITool(plain as any));
    const declared = gemini().invocationParams({ tools: [current] }).tools;
    assert.ok(declared[0].functionDeclarations[0].parameters.properties.medicines);
    assert.deepEqual(declared, gemini().invocationParams({ tools: [plain] }).tools);
  });
}

test('all medical tools bind to Gemini and to OpenAI, including strict mode', () => {
  assert.equal(gemini().invocationParams({ tools }).tools[0].functionDeclarations.length, tools.length);
  const openai = new ChatOpenAI({ apiKey: 'k', model: 'gpt-4o-mini' });
  assert.ok(openai.bindTools(tools)); assert.ok(openai.bindTools(tools, { strict: true } as any));
});
