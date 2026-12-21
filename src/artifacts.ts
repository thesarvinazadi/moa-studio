import { lstat, mkdir, open, readdir, realpath } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join, resolve, relative, dirname } from 'node:path';

const allowed = /\.(txt|md|json|csv|html|css|js|mjs|ts|tsx|py|yaml|yml|sql|svg)$/i;
export class ArtifactWorkspace {
  constructor(readonly root: string) {}

  private async safePath(path: string): Promise<string> {
    if (typeof path !== 'string' || path.split('/').length > 8 || path.length > 160 || !/^[a-zA-Z0-9][a-zA-Z0-9_./-]*$/.test(path) || path.split('/').some(part => !part || part === '.' || part === '..' || part.startsWith('.')) || !allowed.test(path)) throw new Error('Invalid artifact path or unsupported extension. Use a relative text-file path.');
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const root = await realpath(this.root);
    const target = resolve(root, path);
    if (relative(root, target).startsWith('..')) throw new Error('Invalid artifact path.');
    let current = root;
    const parts = path.split('/');
    for (const part of parts) {
      current = join(current, part);
      const info = await lstat(current).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; return undefined; });
      if (info?.isSymbolicLink()) throw new Error('Artifact symlinks are not permitted.');
      if (info && current !== target && !info.isDirectory()) throw new Error('Invalid artifact directory.');
    }
    return target;
  }

  async write(path: string, content: string): Promise<string> {
    if (typeof content !== 'string' || Buffer.byteLength(content) > 128 * 1024) throw new Error('An artifact is limited to 128 KiB of text.');
    const target = await this.safePath(path);
    const files = await this.list();
    const existing = files.find(file => file.path === path);
    if (!existing && files.length >= 30) throw new Error('A node can create at most 30 artifacts.');
    if (files.reduce((sum, file) => sum + file.bytes, 0) - (existing?.bytes ?? 0) + Buffer.byteLength(content) > 1024 * 1024) throw new Error('Node artifacts exceed the 1 MiB limit.');
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    const handle = await open(target, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o600);
    try { await handle.writeFile(content, 'utf8'); } finally { await handle.close(); }
    return `Wrote ${Buffer.byteLength(content)} bytes to ${path}. This file was not executed.`;
  }

  async read(path: string): Promise<string> {
    const target = await this.safePath(path);
    const handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      if ((await handle.stat()).size > 128 * 1024) throw new Error('Artifact too large.');
      return await handle.readFile('utf8');
    } finally { await handle.close(); }
  }

  async list(): Promise<{ path: string; bytes: number }[]> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const files: { path: string; bytes: number }[] = [];
    const walk = async (path: string, depth: number) => {
      if (depth > 8) throw new Error('Artifact directory nesting exceeds eight levels.');
      for (const entry of await readdir(join(this.root, path), { withFileTypes: true })) {
        const child = path ? `${path}/${entry.name}` : entry.name;
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) await walk(child, depth + 1);
        else if (entry.isFile()) files.push({ path: child, bytes: (await lstat(join(this.root, child))).size });
      }
    };
    await walk('', 0);
    return files;
  }

  async check(path: string, mode: string, expected?: string): Promise<string> {
    const content = await this.read(path);
    if (mode === 'json') { JSON.parse(content); return 'PASS: valid JSON.'; }
    if (mode === 'contains' && typeof expected === 'string' && expected.length > 0 && expected.length <= 8000) {
      if (!content.includes(expected)) throw new Error('FAIL: exact text not found.');
      return 'PASS: exact text found.';
    }
    throw new Error('Check mode must be json or contains with nonempty expected text. No code is executed.');
  }
}
