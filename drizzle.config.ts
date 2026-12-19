// Migrations per service: SVC=payments npx drizzle-kit generate
// Each service database gets its own tables plus its own outbox and inbox.
import { defineConfig } from 'drizzle-kit';

const svc = process.env.SVC;
if (!svc) throw new Error('set SVC to a service name');

export default defineConfig({
  dialect: 'postgresql',
  schema: ['src/lib/outbox-schema.ts', `src/services/${svc}/schema.ts`],
  out: `drizzle/${svc}`,
});
