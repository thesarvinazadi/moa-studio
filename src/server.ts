import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { chmod, mkdir, readFile, stat } from 'node:fs/promises';
import { join, resolve, extname } from 'node:path';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { validId, validatePipeline } from '../shared/graph.js';
import type { Pipeline, Catalog } from '../shared/types.js';
import { JsonStore } from './store.js';
import { PipelineRunner, type ModelAdapter } from './runner.js';
import { PiModels } from './models.js';
import { ArtifactWorkspace } from './artifacts.js';
import { GapcodeSubscription, type SubscriptionAccess } from './subscription.js';
import { PiBridge } from './pi-bridge.js';

const same = (left: string, right: string) => left.length === right.length && timingSafeEqual(Buffer.from(left), Buffer.from(right));
const active = new Set(['queued', 'running']);
const mime: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.ico': 'image/x-icon' };
const csp = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

async function body(request: IncomingMessage): Promise<Record<string, unknown>> {
  if (!String(request.headers['content-type']).startsWith('application/json')) throw new Error('Send application/json.');
  const chunks: Buffer[] = []; let size = 0;
  for await (const chunk of request) { size += Buffer.byteLength(chunk); if (size > 512 * 1024) throw new Error('Request exceeds 512 KiB.'); chunks.push(Buffer.from(chunk)); }
  const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected a JSON object.');
  return value;
}
function json(response: ServerResponse, status: number, value: unknown) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(value));
}
export interface StudioOptions {
  dataDirectory: string;
  webDirectory: string;
  models: ModelAdapter & { catalog(): Promise<Catalog>; validate(pipeline: Pipeline): Promise<void> };
  subscription?: SubscriptionAccess;
  port?: number;
}

export async function createStudio(options: StudioOptions) {
  await mkdir(options.dataDirectory, { recursive: true, mode: 0o700 });
  await chmod(options.dataDirectory, 0o700);
  const pipelines = new JsonStore<Pipeline>(join(options.dataDirectory, 'pipelines'));
  const runner = new PipelineRunner(join(options.dataDirectory, 'runs'), options.models);
  await runner.initialize();
  const subscription = options.subscription ?? new GapcodeSubscription({ directory: options.dataDirectory });
  const sessionKey = randomBytes(32).toString('hex');
  const csrf = randomBytes(24).toString('hex');
  const streams = new Set<ServerResponse>();
  let address = '';
  let activeStreams = 0;
  const bridge = new PiBridge({ directory: join(options.dataDirectory, 'pi'), protectedDirectory: options.dataDirectory, catalog: () => options.models.catalog(), origin: () => `http://${address}` });
  await bridge.initialize();
  let admissions: Promise<unknown> = Promise.resolve();
  const admit = <T,>(operation: () => Promise<T>) => { const next = admissions.then(operation); admissions = next.catch(() => {}); return next; };

  const server = createServer(async (request, response) => {
    response.setHeader('Content-Security-Policy', csp);
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    response.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    try {
      if (request.headers.host !== address) { json(response, 403, { error: 'Invalid host. Open the printed loopback address.' }); return; }
      const origin = `http://${address}`;
      if ((request.headers.origin && request.headers.origin !== origin) || (request.headers['sec-fetch-site'] && !['none', 'same-origin'].includes(String(request.headers['sec-fetch-site'])))) { json(response, 403, { error: 'Cross-origin requests are not allowed.' }); return; }
      const url = new URL(request.url ?? '/', origin);
      const route = url.pathname;
      if (route.startsWith('/pi-bridge/native/')) {
        if (request.method !== 'POST') { json(response, 405, { error: 'Native bridge requires POST.' }); return; }
        const input = await body(request);
        const token = String(request.headers.authorization ?? '').replace(/^Bearer /, '');
        if (route === '/pi-bridge/native/connect') { json(response, 200, await bridge.connect(input)); return; }
        if (route === '/pi-bridge/native/control') { json(response, 200, await bridge.control(token, input)); return; }
        if (route === '/pi-bridge/native/guard') { json(response, 200, await bridge.guard(token, input)); return; }
        json(response, 404, { error: 'Unknown native bridge operation.' }); return;
      }
      const session = request.headers.cookie?.split(';').map(cookie => cookie.trim()).find(cookie => cookie.startsWith('moa_session='))?.slice(12) ?? '';
      const authenticated = same(session, sessionKey);
      if (route === '/api/session' && request.method === 'GET') {
        if (!authenticated) response.setHeader('Set-Cookie', `moa_session=${sessionKey}; HttpOnly; SameSite=Strict; Path=/; Max-Age=86400`);
        json(response, 200, { csrf, localOnly: true }); return;
      }
      if (route.startsWith('/api/')) {
        if (!authenticated) { json(response, 401, { error: 'Reload the studio to start a local session.' }); return; }
        if (request.method !== 'GET' && !same(String(request.headers['x-csrf-token'] ?? ''), csrf)) { json(response, 403, { error: 'Invalid session token. Reload and try again.' }); return; }
        if (route === '/api/pi/state' && request.method === 'GET') { await bridge.sweep(); json(response, 200, bridge.state()); return; }
        if (route === '/api/pi/pair' && request.method === 'POST') { await body(request); json(response, 200, bridge.createCode()); return; }
        if (route === '/api/pi/jobs' && request.method === 'POST') {
          const input = await body(request);
          const job = await admit(async () => { if (runner.list().some(run => active.has(run.status))) throw new Error('A Studio run is already running. Finish or stop it before submitting a Pi team.'); return bridge.submit(input); });
          json(response, 202, job); return;
        }
        const piMatch = route.match(/^\/api\/pi\/jobs\/([a-zA-Z0-9_-]+)(\/cancel)?$/);
        if (piMatch && validId(piMatch[1])) {
          if (piMatch[2] && request.method === 'POST') { await body(request); await bridge.cancel(piMatch[1]); json(response, 202, { stopping: true }); return; }
          if (!piMatch[2] && request.method === 'GET') { const job = bridge.get(piMatch[1]); json(response, job ? 200 : 404, job ?? { error: 'Pi job not found.' }); return; }
        }
        if (route === '/api/catalog' && request.method === 'GET') { json(response, 200, await options.models.catalog()); return; }
        if (route === '/api/subscription' && request.method === 'GET') { json(response, 200, await subscription.state()); return; }
        if (route === '/api/subscription/refresh' && request.method === 'POST') { await body(request); json(response, 200, await subscription.refresh()); return; }
        if (route === '/api/subscription/preferences' && request.method === 'POST') { json(response, 200, await subscription.savePreferences((await body(request)).preferences)); return; }
        if (route === '/api/pipelines' && request.method === 'GET') { json(response, 200, await pipelines.list()); return; }
        if (route === '/api/pipelines' && request.method === 'POST') { const pipeline = validatePipeline((await body(request)).pipeline); await pipelines.save(pipeline); json(response, 200, pipeline); return; }
        if (route === '/api/runs' && request.method === 'GET') { json(response, 200, runner.list()); return; }
        if (route === '/api/runs' && request.method === 'POST') {
          const input = await body(request);
          const pipeline = validatePipeline(input.pipeline);
          if (input.mode !== 'live' && input.mode !== 'rehearsal') throw new Error('Choose live or rehearsal.');
          if (input.mode === 'live') {
            if (input.confirm !== true) throw new Error('Confirm the live provider requests before running.');
            await options.models.validate(pipeline);
          }
          if (typeof input.prompt !== 'string') throw new Error('The task must be text.');
          const run = await admit(async () => { await bridge.sweep(); if (bridge.active()) throw new Error('A Pi team is already running or queued. Finish or stop it first.'); return runner.start(pipeline, input.prompt as string, input.mode as 'live' | 'rehearsal'); });
          json(response, 202, run); return;
        }
        const match = route.match(/^\/api\/runs\/([a-zA-Z0-9_-]+)(?:\/(events|cancel|artifact))?$/);
        if (match && validId(match[1])) {
          const id = match[1]; const run = runner.get(id);
          if (!run) { json(response, 404, { error: 'Run not found.' }); return; }
          if (!match[2] && request.method === 'GET') { json(response, 200, run); return; }
          if (match[2] === 'cancel' && request.method === 'POST') { await runner.cancel(id); json(response, 202, { stopping: active.has(run.status) }); return; }
          if (match[2] === 'artifact' && request.method === 'GET') {
            const nodeId = url.searchParams.get('node') ?? ''; const path = url.searchParams.get('path') ?? '';
            if (!run.artifacts.some(artifact => artifact.nodeId === nodeId && artifact.path === path)) { json(response, 404, { error: 'Artifact not found.' }); return; }
            const text = await new ArtifactWorkspace(join(options.dataDirectory, 'runs', 'artifacts', id, nodeId)).read(path);
            const filename = path.split('/').at(-1)!.replace(/[^a-zA-Z0-9_.-]/g, '_');
            response.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Disposition': `attachment; filename="${filename}"`, 'Cache-Control': 'no-store', 'Content-Security-Policy': "sandbox; default-src 'none'" });
            response.end(text); return;
          }
          if (match[2] === 'events' && request.method === 'GET') {
            if (activeStreams >= 12) { json(response, 429, { error: 'Too many event streams. Close extra tabs.' }); return; }
            response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
            response.flushHeaders();
            activeStreams++; streams.add(response);
            const send = (value: unknown) => {
              if (!response.destroyed && response.writableLength < 1024 * 1024) response.write(`data: ${JSON.stringify(value)}\n\n`);
              else response.destroy();
            };
            const unsubscribe = runner.subscribe(id, send);
            send({ type: 'snapshot', run: runner.get(id) });
            const heartbeat = setInterval(() => response.write(': heartbeat\n\n'), 15000);
            response.on('close', () => { clearInterval(heartbeat); unsubscribe(); streams.delete(response); activeStreams--; });
            return;
          }
        }
        json(response, 404, { error: 'API route not found.' }); return;
      }
      if (request.method !== 'GET' && request.method !== 'HEAD') { response.writeHead(405); response.end(); return; }
      const relative = route === '/' ? 'index.html' : decodeURIComponent(route).slice(1);
      const path = resolve(options.webDirectory, relative);
      if (!path.startsWith(resolve(options.webDirectory) + '/') || relative.split('/').some(part => part.startsWith('.')) || !mime[extname(path)]) { response.writeHead(404); response.end('Not found'); return; }
      const info = await stat(path).catch(() => undefined);
      if (!info?.isFile()) { response.writeHead(404); response.end('Build the frontend with npm run build.'); return; }
      response.writeHead(200, { 'Content-Type': mime[extname(path)], 'Cache-Control': path.endsWith('.html') ? 'no-store' : 'public, max-age=3600' });
      response.end(request.method === 'HEAD' ? undefined : await readFile(path));
    } catch (error) {
      if (response.headersSent) { response.end(); return; }
      const message = error instanceof Error ? error.message : 'Request failed.';
      json(response, message.includes('already running') ? 409 : 400, { error: message.slice(0, 1000) });
    }
  });
  server.requestTimeout = 30000;
  server.headersTimeout = 15000;
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(options.port ?? 4317, '127.0.0.1', () => { server.off('error', reject); resolve(); }); });
  address = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url: `http://${address}`, runner, bridge,
    async close() { await runner.shutdown(); for (const stream of streams) stream.end(); await new Promise<void>(resolve => { server.close(() => resolve()); server.closeIdleConnections(); }); },
  };
}

const direct = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (direct) {
  const root = resolve(process.cwd());
  const models = new PiModels(); await models.initialize();
  const studio = await createStudio({ dataDirectory: join(root, 'data'), webDirectory: join(root, 'dist/web'), models, port: Number(process.env.PORT ?? 4317) });
  console.log(`MOA Studio · ${studio.url}\nLocal-only. Live runs require confirmation. Rehearsal makes no model requests.`);
  const stop = () => { void studio.close().then(() => process.exit(0)); };
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
}
