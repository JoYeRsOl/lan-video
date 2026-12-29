function seconds(value) {
  const match = /^(\d+):([0-5]\d):([0-5]\d(?:\.\d+)?)$/.exec(value);
  return match ? Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]) : null;
}

export function inputDuration(log) {
  const match = /^\s*Duration: ([\d:.]+),/m.exec(log);
  return match ? seconds(match[1]) : null;
}

export function createProgressReader(duration, publish) {
  let pending = '';
  let processed = 0;
  let speed = null;
  return (chunk) => {
    const lines = (pending + chunk).split('\n');
    pending = lines.pop();
    for (const line of lines) {
      const [key, raw] = line.trim().split('=', 2);
      if (key === 'out_time_us' && /^-?\d+$/.test(raw)) {
        const time = Number(raw) / 1_000_000;
        if (Number.isFinite(time)) processed = Math.max(processed, time);
      } else if (key === 'speed') {
        const rate = Number(raw?.replace(/x$/, ''));
        speed = Number.isFinite(rate) && rate > 0 ? rate : null;
      } else if (key === 'progress' && (raw === 'continue' || raw === 'end')) {
        const total = duration();
        const known = Number.isFinite(total) && total > 0;
        publish({
          phase: raw === 'end' ? 'saving' : 'encoding',
          processed,
          duration: known ? total : null,
          percent: known ? Math.min(99, Math.floor(100 * processed / total)) : null,
          eta: raw === 'continue' && known && speed ? Math.max(0, Math.ceil((total - processed) / speed)) : null,
        });
      }
    }
  };
}
