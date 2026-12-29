import { randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';

const hex = (value, length) => typeof value === 'string' && value.length === length && /^[a-f0-9]+$/.test(value);

export function validCheckpoint(value) {
  return value && hex(value.id, 64) && hex(value.revision, 64) &&
    (value.variant === null || hex(value.variant, 64)) && hex(value.writer, 32) &&
    Number.isSafeInteger(value.sequence) && value.sequence > 0 &&
    Number.isFinite(value.position) && value.position >= 0 && value.position <= 1e7 &&
    Number.isFinite(value.rate) && value.rate >= 0.25 && value.rate <= 4;
}

export async function createWatchSession(path) {
  let current = null;
  try {
    const data = JSON.parse(await readFile(path, 'utf8'));
    if (validCheckpoint(data)) current = data;
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
  }
  let writes = Promise.resolve();

  function save(value, claim) {
    const task = writes.then(async () => {
      if (current?.writer === value.writer ? value.sequence <= current.sequence : !claim) return false;
      const { id, revision, variant, writer, sequence, position, rate } = value;
      const next = { id, revision, variant, writer, sequence, position, rate };
      const tmp = `${path}.${randomUUID()}.tmp`;
      try {
        await writeFile(tmp, JSON.stringify(next), { flag: 'wx' });
        await rename(tmp, path);
        current = next;
      } finally {
        await rm(tmp, { force: true });
      }
      return true;
    });
    writes = task.catch(() => {});
    return task;
  }

  return { save, read: () => current };
}
