export function parseRange(header, size) {
  // Ignore unsupported units, malformed headers and multi-range requests.
  if (typeof header !== 'string') return { status: 200 };
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!match || (!match[1] && !match[2])) return { status: 200 };

  const total = BigInt(size);
  if (total === 0n) return { status: 416 };

  let start;
  let end;
  if (!match[1]) {
    const suffix = BigInt(match[2]);
    if (suffix === 0n) return { status: 416 };
    start = suffix >= total ? 0n : total - suffix;
    end = total - 1n;
  } else {
    start = BigInt(match[1]);
    end = match[2] ? BigInt(match[2]) : total - 1n;
    if (start >= total || start > end) return { status: 416 };
    if (end >= total) end = total - 1n;
  }
  return { status: 206, start: Number(start), end: Number(end) };
}
