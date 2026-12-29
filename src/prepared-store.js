import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export function createPreparedStore(root) {
  // Bump the schema/key prefix when the cached encoding format changes.
  const location = (version) => join(root, createHash('sha256').update(`v1:${version}`).digest('hex'));
  const filename = (directory, entry) => join(directory, entry.file);
  const publicEntry = ({ file: _file, ...entry }) => entry;

  async function read(directory) {
    try {
      const entries = JSON.parse(await readFile(join(directory, 'index.json'), 'utf8'));
      if (!Array.isArray(entries)) return [];
      return entries.filter((entry) => entry && typeof entry.variant === 'string' &&
        /^[a-f0-9]{64}$/.test(entry.variant) && typeof entry.file === 'string' &&
        /^[a-f0-9-]{36}\.mp4$/.test(entry.file) && Number.isSafeInteger(entry.size) && entry.size > 0 && entry.tracks);
    } catch (error) {
      if (error.code === 'ENOENT' || error instanceof SyntaxError) return [];
      throw error;
    }
  }

  async function write(directory, entries) {
    const temporary = join(directory, `${randomUUID()}.json.tmp`);
    try {
      await writeFile(temporary, JSON.stringify(entries), { flag: 'wx' });
      await rename(temporary, join(directory, 'index.json'));
    } finally {
      await rm(temporary, { force: true });
    }
  }

  async function find(directory, entries, variant) {
    for (const entry of entries) {
      if (variant !== undefined && entry.variant !== variant) continue;
      try {
        const stats = await lstat(filename(directory, entry));
        if (stats.isFile() && stats.nlink === 1 && stats.size === entry.size) return entry;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
    return null;
  }

  async function preferred(version, variant) {
    const directory = location(version);
    const entry = await find(directory, await read(directory), variant);
    return entry && publicEntry(entry);
  }

  async function prepare(version, variant, encode) {
    const directory = location(version);
    const entries = await read(directory);
    const existing = await find(directory, entries, variant);
    const others = entries.filter((entry) => entry.variant !== variant);
    if (existing) {
      if (entries[0] !== existing) await write(directory, [existing, ...others]);
      return publicEntry(existing);
    }

    await mkdir(directory, { recursive: true, mode: 0o700 });
    const file = `${randomUUID()}.mp4`;
    const target = join(directory, file);
    const temporary = `${target}.part`;
    let committed = false;
    try {
      const result = await encode(temporary);
      await rename(temporary, target);
      const entry = { ...result, file, variant };
      await write(directory, [entry, ...others]);
      committed = true;
      return publicEntry(entry);
    } finally {
      if (!committed) {
        await rm(temporary, { force: true });
        await rm(target, { force: true });
      }
    }
  }

  async function openPrepared(version, variant) {
    const directory = location(version);
    const entry = await find(directory, await read(directory), variant);
    if (!entry) return null;
    try {
      return { file: await open(filename(directory, entry), 'r'), size: entry.size };
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }

  return { preferred, prepare, openPrepared };
}
