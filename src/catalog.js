import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { dirname, extname, join, relative } from 'node:path';

const collator = new Intl.Collator('ru', { numeric: true, sensitivity: 'base' });
const statOptions = { bigint: true };
const readFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const extensions = new Set(['.mp4', '.mkv']);

function isMissing(error) {
  return ['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code);
}

function sameEntry(left, right) {
  return left.dev === right.dev && left.ino === right.ino;
}

function isAllowedFile(stats) {
  return stats.isFile() && stats.nlink === 1n && stats.size <= BigInt(Number.MAX_SAFE_INTEGER);
}

function sourceVersion(id, stats) {
  return `${id}:${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`;
}

export const sourceRevision = (version) => createHash('sha256').update(version).digest('hex');

export async function createCatalog(directory) {
  let root;
  let rootStats;
  try {
    root = await realpath(directory);
    rootStats = await lstat(root, statOptions);
    if (!rootStats.isDirectory()) throw new Error('не папка');
  } catch {
    throw new Error('VIDEO_DIR должна указывать на существующую папку, доступную для чтения.');
  }

  let ids = new Map();

  async function isOriginalRoot() {
    const current = await lstat(root, statOptions);
    return current.isDirectory() && sameEntry(rootStats, current) &&
      relative(root, await realpath(root)) === '';
  }

  async function inspect(path) {
    const stats = await lstat(path, statOptions);
    if (!isAllowedFile(stats)) return null;
    const canonical = await realpath(path);
    return relative(root, dirname(canonical)) === '' ? stats : null;
  }

  async function list() {
    if (!await isOriginalRoot()) throw new Error('Папка VIDEO_DIR была заменена.');
    const entries = await readdir(root, { withFileTypes: true });
    const videos = [];
    const nextIds = new Map();

    for (const entry of entries) {
      if (!entry.isFile() || !extensions.has(extname(entry.name).toLowerCase())) continue;
      try {
        const stats = await inspect(join(root, entry.name));
        if (!stats) continue;
        const id = createHash('sha256').update(entry.name).digest('hex');
        nextIds.set(id, entry.name);
        videos.push({ id, name: entry.name, size: Number(stats.size), version: sourceVersion(id, stats) });
      } catch (error) {
        // The directory can change while it is being scanned.
        if (!isMissing(error)) throw error;
      }
    }

    videos.sort((a, b) => collator.compare(a.name, b.name) || a.name.localeCompare(b.name));
    ids = nextIds;
    return videos;
  }

  async function openVideo(id) {
    const name = ids.get(id);
    if (!name) return null;
    const path = join(root, name);
    let file;
    try {
      if (!await isOriginalRoot()) return null;
      const before = await inspect(path);
      if (!before) return null;
      file = await open(path, readFlags);
      const opened = await file.stat(statOptions);
      const after = await inspect(path);
      if (!isAllowedFile(opened) || !after || !sameEntry(before, opened) ||
          !sameEntry(after, opened) || !await isOriginalRoot()) return null;

      const result = {
        file, name,
        size: Number(opened.size),
        format: extname(name).slice(1).toLowerCase(),
        version: sourceVersion(id, opened),
      };
      file = undefined; // Ownership transfers to the response handler.
      return result;
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    } finally {
      if (file) await file.close();
    }
  }

  try {
    await list();
  } catch {
    throw new Error('Не удалось прочитать VIDEO_DIR. Проверьте папку и разрешения.');
  }
  return { list, openVideo, root };
}
