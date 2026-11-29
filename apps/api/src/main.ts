// GRYFYN API entry point.
import { mkdir } from 'node:fs/promises';
import { buildApp } from './app.ts';
import { loadConfig } from './config.ts';

const cfg = loadConfig();
await mkdir(cfg.GRYFYN_DATA_DIR, { recursive: true, mode: 0o700 });
// Local (file://) repositories are for development and tests only.
const allowLocalRepos = process.env.GRYFYN_ALLOW_LOCAL_REPOS === '1';
const app = await buildApp(cfg, { logger: true, allowLocalRepos });
await app.server.listen({ port: cfg.GRYFYN_PORT, host: cfg.GRYFYN_HOST });

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.once(sig, () => {
    app.server.log.info(`${sig}: shutting down`);
    app.close().then(() => process.exit(0), () => process.exit(1));
  });
}
