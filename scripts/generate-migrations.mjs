// Generates Drizzle SQL migrations for every service from its schema files.
//   npm run db:generate
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';

for (const svc of readdirSync('src/services')) {
  console.log(`--- ${svc}`);
  const r = spawnSync('npx drizzle-kit generate --config drizzle.config.ts', {
    stdio: 'inherit',
    shell: true,
    env: { ...process.env, SVC: svc },
  });
  if (r.status !== 0) process.exit(r.status ?? 1);
}
