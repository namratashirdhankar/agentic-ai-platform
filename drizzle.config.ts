import { defineConfig } from 'drizzle-kit';
export default defineConfig({ dialect: 'postgresql', schema: './backend/src/platform/schema.ts', out: './drizzle' });
