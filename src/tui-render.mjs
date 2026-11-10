/**
 * TUI frame rendering — pure. Given render state and terminal dimensions,
 * build the ANSI string for one full-screen frame. No I/O, so every layout
 * decision is unit-testable without a real terminal.
 *
 * The frame is a full redraw: each row is positioned and cleared, so a taller
 * previous frame never leaves stale rows behind. Streamed tokens land only in
 * the scrollback region because the input line is always drawn last.
 */

import { matchCommands } from './tui-commands.mjs';

const RESET = '\x1b[0m';
const DIM = '\x1b[2m';
const BOLD = '\x1b[1m';
const NOBOLD = '\x1b[22m';
const ITALIC = '\x1b[3m';
const NOITALIC = '\x1b[23m';
const REVERSE = '\x1b[7m';
const YELLOW = '\x1b[33m';
const CYAN = '\x1b[36m';
const DEFAULT_FG = '\x1b[39m';

// biome-ignore lint/suspicious/noControlCharactersInRegex: matching ANSI SGR (color) escapes requires the ESC control char
const ANSI = /\x1b\[[0-9;]*m/;
const ANSI_GLOBAL = new RegExp(ANSI.source, 'g');

/** Display width of a string, ignoring ANSI color escapes. */
export function displayWidth(str) {
  return str.replace(ANSI_GLOBAL, '').length;
}

/**
 * Wrap a line to `width` display columns, treating ANSI escapes as zero width
 * and never splitting one across a break. Returns at least one line (possibly
 * empty), so an empty logical line still occupies a row.
 * @returns {string[]}
 */
export function wrapAnsi(line, width) {
  if (width <= 0) {
    return [line];
  }
  const out = [];
  let cur = '';
  let col = 0;
  let i = 0;
  while (i < line.length) {
    if (line[i] === '\x1b') {
      const match = ANSI.exec(line.slice(i));
      if (match && match.index === 0) {
        cur += match[0];
        i += match[0].length;
        continue;
      }
    }
    cur += line[i];
    col += 1;
    i += 1;
    if (col === width) {
      out.push(cur);
      cur = '';
      col = 0;
    }
  }
  // Drop a trailing piece that is only escapes (zero display width) so it
  // doesn't render as a spurious blank line; always keep at least one line.
  if ((cur !== '' && displayWidth(cur) > 0) || out.length === 0) {
    out.push(cur);
  }
  return out;
}

/** Truncate a string to `width` display columns, keeping escapes intact. */
export function truncateAnsi(str, width) {
  if (displayWidth(str) <= width) {
    return str;
  }
  let out = '';
  let col = 0;
  let i = 0;
  while (i < str.length && col < width) {
    if (str[i] === '\x1b') {
      const match = ANSI.exec(str.slice(i));
      if (match && match.index === 0) {
        out += match[0];
        i += match[0].length;
        continue;
      }
    }
    out += str[i];
    col += 1;
    i += 1;
  }
  return out + RESET;
}

/**
 * Render one line of simple inline Markdown to ANSI: **bold**, *italic* /
 * _italic_, `code`, `- `/`* ` bullets, and `#` headings. Applied to streamed
 * assistant text as it enters scrollback; chrome lines are already ANSI and
 * are not passed through here. Deliberately line-scoped and best-effort -- no
 * block parsing, no nesting beyond a single span.
 * @param {string} line
 * @returns {string}
 */
export function renderMarkdown(line) {
  const heading = /^\s*(#{1,6})\s+(.*)$/.exec(line);
  if (heading) {
    return `${BOLD}${inlineMarkdown(heading[2])}${NOBOLD}`;
  }
  const bullet = /^(\s*)[-*]\s+(.*)$/.exec(line);
  if (bullet) {
    return `${bullet[1]}${DIM}•${RESET} ${inlineMarkdown(bullet[2])}`;
  }
  return inlineMarkdown(line);
}

// Inline spans only. Code is substituted first so its contents aren't treated
// as emphasis; bold (**) before italic (*) so a double star isn't read as two
// empty italics. Italic requires non-space just inside the markers, and the
// underscore form requires word boundaries, so prose stars and identifiers
// like run_command are left alone.
function inlineMarkdown(text) {
  return text
    .replace(/`([^`]+)`/g, `${CYAN}$1${DEFAULT_FG}`)
    .replace(/\*\*([^*]+)\*\*/g, `${BOLD}$1${NOBOLD}`)
    .replace(/\*(\S(?:[^*\n]*\S)?)\*/g, `${ITALIC}$1${NOITALIC}`)
    .replace(/(^|\W)_(\S(?:[^_\n]*\S)?)_(?=\W|$)/g, `$1${ITALIC}$2${NOITALIC}`);
}

/**
 * Build one full-screen frame.
 * @param {import('./tui-state.mjs').TuiState} state
 * @param {{ rows: number, cols: number }} size
 * @param {number} [now] - Current epoch ms, for the elapsed clock (injectable)
 * @returns {string}
 */
export function renderFrame(state, size, now = Date.now()) {
  const rows = Math.max(size.rows || 0, 4);
  const cols = Math.max(size.cols || 0, 8);

  const lines = new Array(rows).fill('');
  lines[0] = truncateAnsi(headerLine(state, now), cols);

  const sepRow = rows - 3;
  const inputRow = rows - 2;
  const hintRow = rows - 1;
  const scrollHeight = Math.max(sepRow - 1, 1);

  const view = scrollbackView(state, cols, scrollHeight);
  const visible = view.lines;
  let pad = scrollHeight - visible.length;
  if (state.scrollAnchor) {
    pad = 0;
  }
  for (let r = 0; r < scrollHeight; r += 1) {
    if (r >= pad) {
      lines[1 + r] = visible[r - pad] ?? '';
    }
  }

  lines[sepRow] = `${DIM}${'─'.repeat(cols)}${RESET}`;
  if (state.scrollAnchor) {
    lines[sepRow] = truncateAnsi(
      `${DIM}↑ ${view.below} lines below · Ctrl+End: live${RESET}`,
      cols,
    );
  }
  lines[inputRow] = truncateAnsi(inputLine(state), cols);
  lines[hintRow] = truncateAnsi(hintLine(state, cols), cols);

  // A trailing RESET per row stops an unclosed color (e.g. a wrapped colored
  // line) from bleeding into the next row.
  let frame = '\x1b[?25l';
  for (let r = 0; r < rows; r += 1) {
    frame += `\x1b[${r + 1};1H\x1b[2K${lines[r]}${RESET}`;
  }
  return frame;
}

function headerLine(state, now) {
  const phase =
    state.running && state.phase
      ? `${CYAN}▸ ${state.phase}${RESET}`
      : state.status;
  const queued = state.queued ? `${DIM} (queued)${RESET}` : '';
  const tokens = `${DIM}${state.tokensIn} in / ${state.tokensOut} out${RESET}`;
  const cost = state.cost ? `  ${DIM}$${state.cost.toFixed(4)}${RESET}` : '';
  const elapsed =
    state.running && state.runStartedAt !== null
      ? `  ${DIM}${Math.round((now - state.runStartedAt) / 1000)}s${RESET}`
      : '';
  return `${BOLD}kodr${RESET} ${DIM}${state.model}${RESET}  ${phase}${queued}  ${tokens}${cost}${elapsed}`;
}

// Scrollback is append-only. Cache completed lines without changing render state.
const wrapCache = new WeakMap();

function wrappedOutput(state, cols) {
  let cache = wrapCache.get(state);
  if (
    !cache ||
    cache.cols !== cols ||
    cache.source !== state.scrollback ||
    cache.offsets.length > state.scrollback.length
  ) {
    cache = { cols, source: state.scrollback, offsets: [], rows: [] };
    wrapCache.set(state, cache);
  }
  for (let i = cache.offsets.length; i < state.scrollback.length; i += 1) {
    cache.offsets.push(cache.rows.length);
    for (const row of wrapAnsi(state.scrollback[i], cols)) {
      cache.rows.push(row);
    }
  }
  const offsets = cache.offsets.slice();
  const live = [];
  if (state.stream) {
    for (const line of state.stream.split('\n')) {
      offsets.push(cache.rows.length + live.length);
      for (const row of wrapAnsi(renderMarkdown(line), cols)) {
        live.push(row);
      }
    }
  }
  return {
    rows: cache.rows,
    live,
    offsets,
    total: cache.rows.length + live.length,
  };
}

function viewStart(state, output, cols, height) {
  const bottom = Math.max(0, output.total - height);
  if (!state.scrollAnchor) {
    return bottom;
  }
  const { line, column } = state.scrollAnchor;
  const base = output.offsets[line] ?? output.total;
  const next = output.offsets[line + 1] ?? output.total;
  const row = Math.min(
    base + Math.floor(column / cols),
    Math.max(base, next - 1),
  );
  return Math.min(Math.max(0, output.total - 1), row);
}

/** Visible output, anchored to a logical line or following the tail. */
export function scrollbackView(state, cols, height) {
  const output = wrappedOutput(state, cols);
  const start = viewStart(state, output, cols, height);
  const end = Math.min(output.total, start + height);
  const lines = [];
  for (let i = start; i < end; i += 1) {
    if (i < output.rows.length) {
      lines.push(output.rows[i]);
    } else {
      lines.push(output.live[i - output.rows.length]);
    }
  }
  return { lines, below: output.total - end };
}

/** Move by display rows; infinities jump to the beginning or live output. */
export function scrollOutput(state, cols, height, delta) {
  const output = wrappedOutput(state, cols);
  const bottom = Math.max(0, output.total - height);
  const start = viewStart(state, output, cols, height);
  const target = Math.max(0, start + delta);
  if (
    target === bottom ||
    (delta > 0 && target > bottom) ||
    output.total <= height
  ) {
    state.scrollAnchor = null;
    return;
  }
  // Find the logical line containing the target display row.
  let lo = 0;
  let hi = output.offsets.length;
  while (lo + 1 < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (output.offsets[mid] <= target) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  state.scrollAnchor = {
    line: lo,
    column: (target - output.offsets[lo]) * cols,
  };
}

function inputLine(state) {
  if (state.approval) {
    return `${YELLOW}run command:${RESET} ${state.approval.command}  ${DIM}[y/N]${RESET}`;
  }
  const before = state.input.slice(0, state.cursor);
  const at = state.input[state.cursor] ?? ' ';
  const after = state.input.slice(state.cursor + 1);
  return `${CYAN}›${RESET} ${before}${REVERSE}${at}${RESET}${after}`;
}

function hintLine(state, cols) {
  if (state.approval) {
    return `${DIM}y: run · n: skip${RESET}`;
  }
  // After a first Ctrl-C, prompt for the confirming second press (see
  // specs/tui.yaml) -- ahead of the autocomplete, so the warning is never
  // hidden by a half-typed command.
  if (state.quitPending) {
    return `${YELLOW}press ctrl-c again to quit${RESET}`;
  }
  // While a slash command is being typed, the hint row turns into a live
  // autocomplete: the primary command names still matching the prefix, narrowing
  // as more is typed (see specs/tui-slash-commands.yaml). Falls back to the
  // static hint once the input isn't a partial command (or matches nothing).
  const matches = matchCommands(state.input);
  if (matches.length > 0) {
    return suggestionLine(matches, cols);
  }
  return `${DIM}enter: send · wheel/pgup: scroll · /help: commands · ctrl-c: quit${RESET}`;
}

// Join `/name` suggestions with the same ` · ` the static hint uses, fitting to
// one row: if they don't all fit, show as many as do and cap with ` …`.
function suggestionLine(names, cols) {
  const sep = ' · ';
  const pieces = names.map((name) => `/${name}`);
  const full = pieces.join(sep);
  if (full.length <= cols) {
    return `${DIM}${full}${RESET}`;
  }
  const ellipsis = ' …';
  const budget = cols - ellipsis.length;
  const shown = [];
  let width = 0;
  for (const piece of pieces) {
    const add = (shown.length === 0 ? 0 : sep.length) + piece.length;
    if (width + add > budget) {
      break;
    }
    shown.push(piece);
    width += add;
  }
  return `${DIM}${shown.join(sep)}${ellipsis}${RESET}`;
}
