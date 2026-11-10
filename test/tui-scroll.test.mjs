import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  renderFrame,
  renderMarkdown,
  scrollbackView,
  scrollOutput,
} from '../src/tui-render.mjs';
import {
  addToken,
  createTuiState,
  flushStream,
  pushLine,
  setApproval,
  setInput,
} from '../src/tui-state.mjs';

function history(count = 30) {
  const state = createTuiState();
  for (let i = 0; i < count; i += 1) {
    pushLine(state, `row ${i}`);
  }
  return state;
}

describe('TUI scrolling', () => {
  it('follows live output and clamps navigation at both ends', () => {
    const state = history();
    assert.deepEqual(scrollbackView(state, 80, 5).lines, [
      'row 25',
      'row 26',
      'row 27',
      'row 28',
      'row 29',
    ]);
    scrollOutput(state, 80, 5, -5);
    assert.equal(scrollbackView(state, 80, 5).lines[0], 'row 20');
    scrollOutput(state, 80, 5, -Infinity);
    assert.equal(scrollbackView(state, 80, 5).lines[0], 'row 0');
    scrollOutput(state, 80, 5, 100);
    assert.equal(state.scrollAnchor, null);
    pushLine(state, 'latest');
    assert.equal(scrollbackView(state, 80, 5).lines.at(-1), 'latest');
    scrollOutput(createTuiState(), 80, 5, -3);
    scrollOutput(history(2), 80, 5, -Infinity);
  });

  it('holds the view through appended output and resuming live shows everything new', () => {
    const state = history();
    scrollOutput(state, 80, 5, -7);
    const before = scrollbackView(state, 80, 5);
    pushLine(state, 'new output');
    addToken(state, 'more\nstreaming');
    const after = scrollbackView(state, 80, 5);
    assert.deepEqual(after.lines, before.lines);
    assert.equal(after.below, before.below + 3);
    scrollOutput(state, 80, 5, Infinity);
    assert.equal(scrollbackView(state, 80, 5).lines.at(-1), 'streaming');
  });

  it('anchors a wrapped stream line through resize and Markdown flush', () => {
    const state = history(2);
    addToken(state, '**abcdefghijklmnopqrstuvwxyz**\nsecond\nthird\nfourth');
    scrollOutput(state, 8, 3, -3);
    const anchor = { ...state.scrollAnchor };
    assert.equal(anchor.line, 2);
    assert.equal(anchor.column, 8);
    const strip = (lines) =>
      // biome-ignore lint/suspicious/noControlCharactersInRegex: strip terminal styling for content assertions
      lines.map((line) => line.replace(/\u001b\[[0-9;]*m/g, ''));
    assert.equal(strip(scrollbackView(state, 8, 3).lines)[0], 'ijklmnop');
    flushStream(state, renderMarkdown);
    assert.equal(strip(scrollbackView(state, 8, 3).lines)[0], 'ijklmnop');
    assert.equal(strip(scrollbackView(state, 10, 3).lines)[0], 'abcdefghij');
    assert.deepEqual(state.scrollAnchor, anchor);
    assert.equal(strip(scrollbackView(state, 8, 3).lines)[0], 'ijklmnop');
  });

  it('keeps prompt, approval, and quit hints visible while browsing', () => {
    const state = history();
    setInput(state, 'draft');
    scrollOutput(state, 80, 6, -10);
    let frame = renderFrame(state, { rows: 10, cols: 80 });
    assert.match(frame, /lines below · Ctrl\+End: live/);
    assert.match(frame, /draft/);
    setApproval(state, 'npm test');
    frame = renderFrame(state, { rows: 10, cols: 80 });
    assert.match(frame, /run command:.*npm test/);
    assert.match(frame, /y: run/);
    assert.equal(state.input, 'draft');
    assert.equal(state.cursor, 5);
    state.approval = null;
    state.quitPending = true;
    assert.match(renderFrame(state, { rows: 10, cols: 80 }), /ctrl-c again/);
  });

  it('keeps the top reading line when resizing to a taller viewport', () => {
    const state = history();
    scrollOutput(state, 80, 5, -2);
    assert.equal(scrollbackView(state, 80, 15).lines[0], 'row 23');
    assert.equal(scrollbackView(state, 80, 15).below, 0);
    scrollOutput(state, 80, 15, -1);
    assert.equal(scrollbackView(state, 80, 15).lines[0], 'row 22');
    scrollOutput(state, 80, 15, 1);
    assert.equal(state.scrollAnchor, null);
  });

  it('reuses completed line wrapping until width changes', () => {
    const state = history();
    let reads = 0;
    state.scrollback = new Proxy(state.scrollback, {
      get(target, key, receiver) {
        if (/^\d+$/.test(String(key))) {
          reads += 1;
        }
        return Reflect.get(target, key, receiver);
      },
    });
    scrollbackView(state, 80, 5);
    assert.equal(reads, 30);
    addToken(state, 'live');
    scrollOutput(state, 80, 5, -1);
    scrollbackView(state, 80, 5);
    assert.equal(reads, 30);
    pushLine(state, 'appended');
    scrollbackView(state, 80, 5);
    assert.equal(reads, 31);
    scrollbackView(state, 40, 5);
    assert.equal(reads, 62);
  });
});
