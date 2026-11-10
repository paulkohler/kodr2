/** Filter terminal mouse reports before readline can mistake them for typing. */
import { emitKeypressEvents } from 'node:readline';
import { PassThrough } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';

const ESC = '\x1b';
export const MOUSE_ON = '\x1b[?1000h\x1b[?1006h';
export const MOUSE_OFF = '\x1b[?1006l\x1b[?1000l';

/** Positive wheel deltas move down; all other mouse events are consumed. */
function wheel(button, onWheel) {
  if (!(button & 64) || button & 32 || (button & 3) > 1) {
    return;
  }
  if (button & 1) {
    onWheel(1);
  } else {
    onWheel(-1);
  }
}

/** Stateful, chunk-independent decoder; flush expires incomplete escapes. */
export function createMouseDecoder(onText, onWheel, maxLength = 128) {
  let pending = '';
  let discard = false;

  function sgr(ch) {
    if (ch === 'M' || ch === 'm') {
      const match = new RegExp(`^${ESC}\\[<(\\d+);(\\d+);(\\d+)$`).exec(
        pending,
      );
      if (
        !discard &&
        match &&
        ch === 'M' &&
        match.slice(1).every((value) => Number.isSafeInteger(Number(value))) &&
        Number(match[2]) > 0 &&
        Number(match[3]) > 0
      ) {
        wheel(Number(match[1]), onWheel);
      }
      pending = '';
      discard = false;
    } else if (pending.length < maxLength && !discard) {
      pending += ch;
    } else {
      discard = true;
    }
  }

  function character(ch) {
    if (pending.startsWith(`${ESC}[M`)) {
      pending += ch;
      if (pending.length === 6) {
        wheel(pending.charCodeAt(3) - 32, onWheel);
        pending = '';
      }
    } else if (ch === ESC) {
      flush();
      pending = ESC;
    } else if (pending.startsWith(`${ESC}[<`)) {
      if (ch < ' ') {
        pending = '';
        discard = false;
        onText(ch);
      } else {
        sgr(ch);
      }
    } else if (pending === ESC && ch === '[') {
      pending += ch;
    } else if (pending === `${ESC}[` && (ch === '<' || ch === 'M')) {
      pending += ch;
    } else {
      const text = pending + ch;
      pending = '';
      onText(text);
    }
  }

  function flush() {
    if (pending === ESC || pending === `${ESC}[`) {
      onText(pending);
    }
    pending = '';
    discard = false;
  }

  return {
    write(text) {
      for (const ch of text) {
        character(ch);
      }
    },
    flush,
    hasPending: () => pending !== '',
  };
}

/** Wire the decoder to an input stream; return an idempotent cleanup function. */
export function attachTuiInput(stdin, onKey, onWheel, options = {}) {
  const keys = new PassThrough();
  const unicode = new StringDecoder('utf8');
  const timeoutMs = options.mouseEscapeTimeoutMs ?? 500;
  let timer;
  let closed = false;
  const decoder = createMouseDecoder(
    (text) => {
      if (!closed) {
        keys.write(text);
      }
    },
    (direction) => {
      if (!closed) {
        onWheel(direction);
      }
    },
    options.maxMouseSequenceLength ?? 128,
  );
  emitKeypressEvents(keys);
  keys.on('keypress', onKey);

  function onData(chunk) {
    if (closed) {
      return;
    }
    clearTimeout(timer);
    let text = chunk;
    if (Buffer.isBuffer(chunk)) {
      text = unicode.write(chunk);
    }
    decoder.write(text);
    if (!closed && decoder.hasPending()) {
      timer = setTimeout(decoder.flush, timeoutMs);
    }
  }

  stdin.on('data', onData);
  return () => {
    closed = true;
    clearTimeout(timer);
    stdin.removeListener('data', onData);
    keys.removeListener('keypress', onKey);
    keys.destroy();
  };
}
