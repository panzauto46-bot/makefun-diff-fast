// solve.js: makefun-diff 1.0.0's patch of { old, new }, computed faster.
//
// The rule is the house reference's (makefun-diff 1.0.0, vendor/makefun-diff/index.js in the kit): a text is cut
// after every "\n" (the last line without one is a line too), the lines both texts share at their start are kept,
// then the lines both share at their end of what is left, and between them Myers's greedy search runs from the
// first lines, on each diagonal keeping the path reaching furthest into the old text and, when a deletion and an
// insertion reach the same point, the deletion's, never moving past either text's end, pruning no edge diagonal,
// following every run of lines equal in both as far as it goes; the first path to reach both ends is the edit
// script. The patch grammar is the reference's: "makefun-diff/1 old=N new=M hunks=H deleted=D inserted=I", then
// per hunk "@ os ol ns nl" and its covered lines ("=", "-", "+" with the line, a line that ends its text without a
// newline written with one and followed by "%"; deletions before insertions in each change run, up to 3 kept lines
// shown before and after one, two runs at most 6 kept lines apart sharing a hunk). Identical texts are the first
// line alone.
//
// How this is faster than the reference while answering identically:
// - Lines are interned to int ids through one Map (content equality, "\n" included), so every later line
//   comparison is an Int32Array integer compare, not a string compare.
// - The tokenizer slices each line once with its "\n" (the reference splits and then concatenates a "\n" onto
//   every line).
// - The search keeps two Int32Array rows of furthest-reaching points instead of the reference's per-step path
//   objects, whose linked components allocate O(D^2) objects; each (d, k) step records its predecessor's
//   direction in one byte of a per-step row. The snake after each step runs over a sentinel-padded copy of the
//   id arrays, so its loop carries no bounds checks.
// - The edit script is rebuilt by walking the recorded directions back from the step that reached both ends and
//   replaying the edits forward, re-walking each snake: the run structure this yields is the reference's, run for
//   run (a run of one kind grows by one line when no kept run separated the edits, as in the reference's
//   addToPath, and a kept run of the snake's length is added when the snake moved, as in its extractCommon).
// - The patch builder is the reference's, on those runs.

/** The patch's first word. */
const FORMAT = 'makefun-diff/1';

/** The kept lines a hunk shows before and after each change run. */
const CONTEXT = 3;

/** Internal op codes: a kept, a deleted and an inserted run. */
const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

/** The direction cells: from diagonal k - 1 by a deletion, from k + 1 by an insertion, no path here. */
const FROM_DELETE = 0;
const FROM_INSERT = 1;
const NO_PATH = 2;

/** Past this edit distance the recorded directions would take more memory than the search is worth (about the
 * distance squared, one byte a step) and the fallback builds the script with path objects the reference's way
 * (never reached by this bounty's inputs, whose edit distances are a few thousand). */
const ROW_LIMIT = 8000;

/** A text's lines, each with its "\n" (the last one without, when the text does not end in one). */
function tokenize(text) {
  const lines = [];
  const len = text.length;
  let start = 0;
  while (start < len) {
    const nl = text.indexOf('\n', start);
    if (nl === -1) {
      lines.push(text.slice(start));
      break;
    }
    lines.push(text.slice(start, nl + 1));
    start = nl + 1;
  }
  return lines;
}

/** make.fun's own patch of input.old into input.new (the header), as makefun-diff 1.0.0 returns it. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const aLines = tokenize(input.old);
  const bLines = tokenize(input.new);
  const n = aLines.length;
  const m = bLines.length;

  // Line ids: two lines are equal exactly when their ids are, in both texts (one table for both).
  const table = new Map();
  const A = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    const s = aLines[i];
    let id = table.get(s);
    if (id === undefined) {
      id = table.size;
      table.set(s, id);
    }
    A[i] = id;
  }
  const B = new Int32Array(m);
  for (let i = 0; i < m; i++) {
    const s = bLines[i];
    let id = table.get(s);
    if (id === undefined) {
      id = table.size;
      table.set(s, id);
    }
    B[i] = id;
  }

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && A[prefix] === B[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && A[n - 1 - suffix] === B[m - 1 - suffix]) suffix++;

  const midN = n - prefix - suffix;
  const midM = m - prefix - suffix;

  // The middle's id arrays with a sentinel past each end that matches nothing (ids are 0 or more, and the two
  // sentinels differ), so the snake loop needs no bounds checks: it stops at the sentinel before an index runs
  // past either array.
  const midA = new Int32Array(midN + 1);
  midA.set(A.subarray(prefix, n - suffix));
  midA[midN] = -1;
  const midB = new Int32Array(midM + 1);
  midB.set(B.subarray(prefix, m - suffix));
  midB[midM] = -2;

  // The edit-script runs, in order, as (kind, count) pairs in two parallel arrays.
  const runsKind = [];
  const runsCount = [];

  // Myers's greedy search over the middle, with each step's direction recorded so the script can be walked back.
  // The recorded rows only grow as deep as the search's last step, the edit distance, so the fast path runs first
  // and bails to the fallback when a search would record more than ROW_LIMIT steps' worth.
  if (forwardPacked(midA, midB, midN, midM, runsKind, runsCount) === 'tooDeep') {
    runsKind.length = 0;
    runsCount.length = 0;
    editRunsLinked(midA, midB, midN, midM, runsKind, runsCount);
  }

  // The common prefix and the common suffix of what is left are runs of the script as well, so the change runs
  // and hunks below land at their positions in the full texts (the reference prepends and appends them the same
  // way, around editRuns's own chain).
  if (prefix > 0) {
    runsKind.unshift(KEEP);
    runsCount.unshift(prefix);
  }
  if (suffix > 0) {
    runsKind.push(KEEP);
    runsCount.push(suffix);
  }

  // The change runs: each a stretch of deletions and insertions between two kept lines, at old line o and new line p.
  const chO = [];
  const chP = [];
  const chDels = [];
  const chIns = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (let r = 0; r < runsKind.length; r++) {
    const kind = runsKind[r];
    const count = runsCount[r];
    if (kind === KEEP) {
      o += count;
      p += count;
      continue;
    }
    let c = chO.length - 1;
    if (c < 0 || chO[c] + chDels[c] !== o || chP[c] + chIns[c] !== p) {
      chO.push(o);
      chP.push(p);
      chDels.push(0);
      chIns.push(0);
      c++;
    }
    if (kind === DELETE) {
      chDels[c] += count;
      o += count;
      deleted += count;
    } else {
      chIns[c] += count;
      p += count;
      inserted += count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (let c = 0; c < chO.length; c++) {
    const h = hunks[hunks.length - 1];
    if (h !== undefined) {
      const prev = h[h.length - 1];
      if (chO[c] - (chO[prev] + chDels[prev]) <= 2 * CONTEXT) {
        h.push(c);
        continue;
      }
    }
    hunks.push([c]);
  }

  // The patch. A line as the patch writes it: its op, the line, a newline, and "%" on a line of its own when it
  // had none. Lines are pushed with their op apart and joined once, so no intermediate string per line is built.
  const out = [
    `${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`,
  ];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, chO[first] - CONTEXT);
    const newStart = chP[first] - (chO[first] - oldStart);
    const after = Math.min(CONTEXT, n - (chO[last] + chDels[last]));
    const oldEnd = chO[last] + chDels[last] + after;
    const newEnd = chP[last] + chIns[last] + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < chO[c]; at++) {
        const l = aLines[at];
        if (l.endsWith('\n')) out.push('=', l);
        else out.push('=', l, '\n%\n');
      }
      for (let i = 0; i < chDels[c]; i++) pushWritten(out, '-', aLines[chO[c] + i]);
      for (let i = 0; i < chIns[c]; i++) pushWritten(out, '+', bLines[chP[c] + i]);
      at = chO[c] + chDels[c];
    }
    for (; at < oldEnd; at++) {
      const l = aLines[at];
      if (l.endsWith('\n')) out.push('=', l);
      else out.push('=', l, '\n%\n');
    }
  }
  return out.join('');
}

/** One written line appended to out: op + the line, "%" on a line of its own when the line had no newline. */
function pushWritten(out, op, line) {
  if (line.endsWith('\n')) {
    out.push(op, line);
  } else {
    out.push(op, line, '\n%\n');
  }
}

/** The edit script of the middle by Myers's greedy search with recorded directions, pushed as (kind, count)
 * pairs: 'done', or 'tooDeep' when the search passed ROW_LIMIT steps (the recorded rows would outgrow their
 * worth) and nothing was pushed. Positions are the reference's: x the last old line consumed (-1 for none), y
 * the last new line, diagonal k = x - y; vRow[k + offset] is the furthest x on k.
 *
 * Each (d, k) step's direction is one byte of rows[d] (0 = from k - 1 by a deletion, the fresh cell's own value,
 * 1 = from k + 1 by an insertion, 2 = no path here). A cell of the previous step's row and its furthest x are
 * read once and carried to the next k, where the same cell is the deletion's base: on diagonal k the insertion's
 * base is the (d-1)-point on k + 1, and on k + 2 the deletion's base is the (d-1)-point on k + 1 again. */
function forwardPacked(midA, midB, midN, midM, runsKind, runsCount) {
  const maxD = midN + midM;
  const offset = maxD + 1;
  const width = 2 * maxD + 3;
  let vPrev = new Int32Array(width);
  let vCur = new Int32Array(width);
  // Step 0: the empty path, snake first.
  let x = -1;
  let y = -1;
  while (midA[x + 1] === midB[y + 1]) {
    x++;
    y++;
  }
  vPrev[offset] = x;
  if (x + 1 >= midN && y + 1 >= midM) {
    const count = x + 1;
    if (count > 0) {
      runsKind.push(KEEP);
      runsCount.push(count);
    }
    return 'done';
  }
  const rows = [new Uint8Array(1)]; // step 0's single cell: the base, alive and never read as a direction
  let dDone = 0;
  let kDone = 0;
  let done = false;
  for (let d = 1; d <= maxD && !done; d++) {
    if (d > ROW_LIMIT) {
      return 'tooDeep';
    }
    const prevRow = rows[d - 1];
    const row = new Uint8Array(2 * d + 1);
    rows.push(row);
    const lastK = d - 2; // the last k whose insertion's base cell exists (k + d <= 2 * (d - 1))
    // The deletion's base for the current k, carried from the previous iteration's insertion base (dead before
    // the first: k = -d has no k - 1 cell in the previous step's row).
    let liveR = false;
    let vR = 0;
    for (let k = -d; k <= d; k += 2) {
      // The insertion's base: the (d-1)-point on k + 1, one new line further if that point is not past the end.
      // The direction row is indexed by cell k + d; the furthest-reaching rows are indexed by diagonal k + offset.
      let liveA = false;
      let vA = 0;
      if (k <= lastK && prevRow[k + d] !== NO_PATH) {
        liveA = true;
        vA = vPrev[k + 1 + offset];
      }
      let byDeletion = -2;
      let byInsertion = -2;
      if (liveR && vR + 1 < midN) {
        byDeletion = vR + 1;
      }
      if (liveA && vA - k < midM) {
        byInsertion = vA;
      }
      if (byInsertion === -2 && byDeletion === -2) {
        row[k + d] = NO_PATH;
      } else {
        // make.fun's tie-break: the candidate further into the old text, and the deletion when both reach one point.
        const del = byDeletion >= byInsertion;
        x = del ? byDeletion : byInsertion;
        y = x - k;
        while (midA[x + 1] === midB[y + 1]) {
          x++;
          y++;
        }
        if (!del) {
          row[k + d] = FROM_INSERT;
        }
        vCur[k + offset] = x;
        if (x + 1 >= midN && y + 1 >= midM) {
          done = true;
          dDone = d;
          kDone = k;
          break;
        }
      }
      liveR = liveA;
      vR = vA;
      liveR = liveA;
      vR = vA;
    }
    const t = vPrev;
    vPrev = vCur;
    vCur = t;
  }
  if (!done) {
    throw new Error('makefun-diff: the search ended without reaching both ends');
  }
  // Walk the recorded directions back from the step that reached both ends: edits[d - 1] is step d's edit.
  const edits = new Uint8Array(dDone);
  let d = dDone;
  let k = kDone;
  while (d > 0) {
    const dir = rows[d][k + d];
    edits[d - 1] = dir;
    k = dir === FROM_DELETE ? k - 1 : k + 1;
    d--;
  }
  // Replay the script: the initial snake, then each edit and the snake after it, as the search built them.
  let rx = -1;
  let ry = -1;
  let count = 0;
  while (midA[rx + 1] === midB[ry + 1]) {
    rx++;
    ry++;
    count++;
  }
  if (count > 0) {
    runsKind.push(KEEP);
    runsCount.push(count);
  }
  let prevEdit = -1;
  let lastIndex = -1;
  for (let s = 0; s < dDone; s++) {
    const dir = edits[s];
    if (dir === FROM_DELETE) rx++;
    else ry++;
    const kind = dir === FROM_DELETE ? DELETE : INSERT;
    if (kind === prevEdit) {
      runsCount[lastIndex]++;
    } else {
      runsKind.push(kind);
      runsCount.push(1);
      prevEdit = kind;
      lastIndex = runsCount.length - 1;
    }
    count = 0;
    while (midA[rx + 1] === midB[ry + 1]) {
      rx++;
      ry++;
      count++;
    }
    if (count > 0) {
      runsKind.push(KEEP);
      runsCount.push(count);
      prevEdit = -1;
      lastIndex = -1;
    }
  }
  return 'done';
}

/** The fallback edit script, built with path objects the reference's way (makefun-diff 1.0.0's editRuns) on the
 * same id arrays: the runs of the script of the middle, pushed as (kind, count) pairs. */
function editRunsLinked(midA, midB, oldLen, newLen, runsKind, runsCount) {
  // Positions are the reference's: oldPos the last old line consumed (-1 for none), a diagonal's index offset by
  // maxEdit.
  const maxEdit = oldLen + newLen;
  const offset = maxEdit + 1;
  const bestPath = new Array(2 * maxEdit + 3);
  bestPath[offset] = { oldPos: -1, last: null, kind: -1 };
  // The initial snake.
  let path = bestPath[offset];
  {
    let oldPos = path.oldPos;
    let newPos = oldPos;
    let common = 0;
    while (midA[oldPos + 1] === midB[newPos + 1]) {
      newPos++;
      oldPos++;
      common++;
    }
    if (common > 0) path.last = { count: common, kind: KEEP, previousComponent: null };
    path.oldPos = oldPos;
    if (path.oldPos + 1 >= oldLen && newPos + 1 >= newLen) {
      runsOf(path.last, runsKind, runsCount);
      return;
    }
  }
  for (let d = 1; d <= maxEdit; d++) {
    for (let k = -d; k <= d; k += 2) {
      const removePath = bestPath[offset + k - 1];
      if (removePath !== undefined) bestPath[offset + k - 1] = undefined;
      const addPath = bestPath[offset + k + 1];
      const canRemove = removePath !== undefined && removePath.oldPos + 1 < oldLen;
      const canAdd = addPath !== undefined && addPath.oldPos - k < newLen;
      if (!canRemove && !canAdd) {
        bestPath[offset + k] = undefined;
        continue;
      }
      const byDeletion = canRemove ? removePath.oldPos + 1 : -2;
      const byInsertion = canAdd ? addPath.oldPos : -2;
      const del = byDeletion >= byInsertion;
      const base = del ? removePath : addPath;
      path = { oldPos: del ? byDeletion : byInsertion, last: null, kind: -1 };
      // One edit, then the snake.
      {
        const kind = del ? DELETE : INSERT;
        const last = base.last;
        if (last !== null && last.kind === kind) {
          path.last = { count: last.count + 1, kind, previousComponent: last.previousComponent };
        } else {
          path.last = { count: 1, kind, previousComponent: last };
        }
      }
      {
        let oldPos = path.oldPos;
        let newPos = oldPos - k;
        let common = 0;
        while (midA[oldPos + 1] === midB[newPos + 1]) {
          newPos++;
          oldPos++;
          common++;
        }
        if (common > 0) path.last = { count: common, kind: KEEP, previousComponent: path.last };
        path.oldPos = oldPos;
        const newPosDone = newPos;
        if (path.oldPos + 1 >= oldLen && newPosDone + 1 >= newLen) {
          runsOf(path.last, runsKind, runsCount);
          return;
        }
        bestPath[offset + k] = path;
      }
    }
  }
  throw new Error('makefun-diff: the search ended without reaching both ends');
}

/** The runs of a path's component chain, pushed in order (the header's rule). */
function runsOf(lastComponent, runsKind, runsCount) {
  const kinds = [];
  const counts = [];
  for (let c = lastComponent; c !== null; c = c.previousComponent) {
    kinds.push(c.kind);
    counts.push(c.count);
  }
  for (let i = kinds.length - 1; i >= 0; i--) {
    runsKind.push(kinds[i]);
    runsCount.push(counts[i]);
  }
}
