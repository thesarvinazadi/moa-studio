import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { validId } from '../shared/graph.js';

export async function atomicJson(path: string, value: unknown): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify(value), { mode: 0o600 });
  await rename(temporary, path);
}

export class JsonStore<T extends { id: string }> {
  private writes: Promise<void> = Promise.resolve();
  constructor(readonly directory: string) {}
  private path(id: string): string {
    if (!validId(id)) throw new Error('Invalid record ID.');
    return join(this.directory, `${id}.json`);
  }
  async list(): Promise<T[]> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const items: T[] = [];
    for (const name of (await readdir(this.directory)).filter(name => name.endsWith('.json'))) {
      const item = await this.get(name.slice(0, -5));
      if (item) items.push(item);
    }
    return items;
  }
  async get(id: string): Promise<T | undefined> {
    try { return JSON.parse(await readFile(this.path(id), 'utf8')) as T; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
  }
  async save(value: T): Promise<void> {
    const path = this.path(value.id);
    const snapshot = structuredClone(value);
    const operation = this.writes.then(async () => {
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      await atomicJson(path, snapshot);
    });
    this.writes = operation.catch(() => {});
    await operation;
  }
}
