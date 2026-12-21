import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createStudio } from '../src/server.js';
import { PiModels } from '../src/models.js';
import { GapcodeSubscription, GAPCODE_USAGE_URL } from '../src/subscription.js';

const dataDirectory = await mkdtemp(join(tmpdir(), 'moa-browser-'));
const models = new PiModels();
await models.initialize();
const authPath = join(dataDirectory, 'fixture-auth.json');
await writeFile(authPath, JSON.stringify({ auth_mode: 'apikey', oauth_origin: true, OPENAI_API_KEY: 'synthetic-subscription-fixture' }), { mode: 0o600 });
const modelsPath = join(dataDirectory, 'fixture-models.json');
await writeFile(modelsPath, JSON.stringify({ fetched_at: new Date().toISOString(), models: (await models.catalog()).models.filter(model => model.provider === 'gapgpt' && model.configured).map(model => ({ slug: model.id })) }));
const subscription = new GapcodeSubscription({ directory: dataDirectory, authPath, modelsPath, fetch: async url => {
  if (url !== GAPCODE_USAGE_URL) throw new Error('Unexpected fixture status URL.');
  const now = Math.floor(Date.now() / 1000);
  return Response.json({ plan_type: 'promax', rate_limit: { allowed: true, limit_reached: false, primary_window: { used_percent: 32, remaining_percent: 68, limit_window_seconds: 18000, reset_at: now + 3600 }, secondary_window: { used_percent: 12, remaining_percent: 88, limit_window_seconds: 604800, reset_at: now + 500000 } }, additional_rate_limits: null });
} });
const studio = await createStudio({ dataDirectory, subscription, webDirectory: resolve('dist/web'), port: 0, models: {
  catalog: () => models.catalog(),
  async validate() { throw new Error('Live requests are disabled in the browser verification server.'); },
  async generate() { throw new Error('Provider calls are forbidden during browser verification.'); },
} });
console.log(studio.url);
const stop = () => { void studio.close().then(() => rm(dataDirectory, { recursive: true, force: true })).then(() => process.exit(0)); };
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
