import assert from 'node:assert/strict';
import test from 'node:test';
import { createProgressReader, inputDuration } from '../src/encoding-progress.js';

test('reads FFmpeg updates across chunk boundaries and estimates time from encoding speed', () => {
  const updates = [];
  const read = createProgressReader(() => 80, (update) => updates.push(update));
  read('out_time_us=2000');
  read('0000\r\nspeed=2x\r\nprogress=continue\r');
  read('\nout_time_us=81000000\nspeed=N/A\nprogress=end\n');
  assert.deepEqual(updates, [
    { phase: 'encoding', processed: 20, duration: 80, percent: 25, eta: 30 },
    { phase: 'saving', processed: 81, duration: 80, percent: 99, eta: null },
  ]);
});

test('handles unknown duration and ignores negative or backward timestamps', () => {
  assert.equal(inputDuration('Input #0\n  Duration: 01:02:03.50, start: 0.0'), 3723.5);
  assert.equal(inputDuration('Input #0\n  Duration: N/A, bitrate: N/A'), null);
  const updates = [];
  const read = createProgressReader(() => null, (update) => updates.push(update));
  read('out_time_us=-1000000\nspeed=N/A\nprogress=continue\nout_time_us=3000000\nprogress=continue\nout_time_us=2000000\nprogress=continue\n');
  assert.deepEqual(updates.map(({ processed, percent, eta }) => [processed, percent, eta]), [
    [0, null, null], [3, null, null], [3, null, null],
  ]);
});
