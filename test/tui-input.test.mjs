import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import { attachTuiInput, createMouseDecoder } from '../src/tui-input.mjs';

function capture(maxLength) {
  const text = [];
  const wheels = [];
  const decoder = createMouseDecoder(
    (value) => text.push(value),
    (value) => wheels.push(value),
    maxLength,
  );
  return { decoder, wheels, text: () => text.join('') };
}

describe('TUI mouse input', () => {
  it('consumes SGR reports at every chunk boundary and preserves adjacent keys', () => {
    const report = '\x1b[<64;10;5M';
    for (let split = 0; split <= report.length; split += 1) {
      const io = capture();
      io.decoder.write(`a${report.slice(0, split)}`);
      io.decoder.write(`${report.slice(split)}b\x1b[<65;10;5Mc`);
      assert.deepEqual(io.wheels, [-1, 1]);
      assert.equal(io.text(), 'abc');
    }
  });

  it('consumes legacy reports split byte by byte', () => {
    const io = capture();
    const up = `\x1b[M${String.fromCharCode(96, 42, 37)}`;
    const down = `\x1b[M${String.fromCharCode(97, 42, 37)}`;
    for (const ch of up + down) {
      io.decoder.write(ch);
    }
    assert.deepEqual(io.wheels, [-1, 1]);
    assert.equal(io.text(), '');
  });

  it('ignores clicks, release, motion, and horizontal wheels, accepts modified vertical wheels', () => {
    const io = capture();
    io.decoder.write(
      '\x1b[<0;1;1M\x1b[<64;1;1m\x1b[<96;1;1M\x1b[<66;1;1M\x1b[<67;1;1M\x1b[<72;1;1M',
    );
    assert.deepEqual(io.wheels, [-1]);
    assert.equal(io.text(), '');
  });

  it('discards malformed, invalid-coordinate, oversized, and expired reports', () => {
    const io = capture(20);
    io.decoder.write('\x1b[<oopsM\x1b[<64;0;1M\x1b[<64;1;1;2M');
    io.decoder.write(`\x1b[<64;${'9'.repeat(200)};1Mok`);
    io.decoder.write('\x1b[<64;');
    io.decoder.flush();
    io.decoder.write('yes');
    assert.deepEqual(io.wheels, []);
    assert.equal(io.text(), 'okyes');
  });

  it('preserves normal escapes and recovers control keys from incomplete reports', () => {
    const io = capture();
    io.decoder.write('\x1b[A\x1b[1;5F\x1b[<64;\x03');
    io.decoder.write('\x1b');
    io.decoder.flush();
    assert.equal(io.text(), '\x1b[A\x1b[1;5F\x03\x1b');
  });

  it('decodes split UTF-8 input and removes its listener and expiry timer on cleanup', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const stdin = new PassThrough();
    const keys = [];
    const wheels = [];
    const detach = attachTuiInput(
      stdin,
      (text, key) => keys.push(text || key.sequence),
      (delta) => wheels.push(delta),
      { mouseEscapeTimeoutMs: 20 },
    );
    const unicode = Buffer.from('猫');
    stdin.write(unicode.subarray(0, 1));
    stdin.write(unicode.subarray(1));
    stdin.write('\x1b[<64;');
    t.mock.timers.tick(20);
    stdin.write('x');
    assert.deepEqual(keys, ['猫', 'x']);
    stdin.write('\x1b[<65;');
    detach();
    detach();
    assert.equal(stdin.listenerCount('data'), 0);
    t.mock.timers.tick(1000);
    stdin.write('1;1My');
    assert.deepEqual(keys, ['猫', 'x']);
    assert.deepEqual(wheels, []);
  });
});
