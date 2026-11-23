// The review snapshots may use either Git's two-way or three-way conflict style.
const linesOf = text => text ? text.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n") : [];
export const markerLine = /^(?:<{7}(?: |$)|\|{7}(?: |$)|={7}$|>{7}(?: |$))/;

export function parseConflicts(text) {
  const lines = linesOf(text), segments = [];
  let stable = 0, start = -1, base = -1, divider = -1;
  for (const [i, line] of lines.entries()) {
    if (!markerLine.test(line)) continue;
    if (line[0] === "<") { start = i; base = divider = -1; continue; }
    if (start < 0) continue;
    if (line[0] === "|" && base < 0 && divider < 0) { base = i; continue; }
    if (line[0] === "=" && divider < 0) { divider = i; continue; }
    if (line[0] === ">" && divider >= 0) {
      if (stable < start) segments.push({ stable: lines.slice(stable, start) });
      segments.push({ conflict: {
        ours: lines.slice(start + 1, base < 0 ? divider : base),
        base: base < 0 ? null : lines.slice(base + 1, divider),
        theirs: lines.slice(divider + 1, i),
      } });
      stable = i + 1;
    }
    start = -1;
  }
  if (stable < lines.length) segments.push({ stable: lines.slice(stable) });
  return segments;
}

// Ordered pairs of matching indices. For large line comparisons, use ordered
// exact matches without allocating a quadratic table. Word comparisons decline instead.
export function alignTokens(a, b, lineComparison = false) {
  const pairs = [];
  let i = 0, j = 0, endA = a.length, endB = b.length;
  while (i < endA && j < endB && a[i] === b[j]) pairs.push([i++, j++]);
  while (endA > i && endB > j && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const height = endA - i, width = endB - j, stride = width + 1;
  if (height * width > 2000000) {
    if (!lineComparison) return null;
    const positions = new Map();
    for (let y = endB - 1; y >= j; y--) {
      if (!positions.has(b[y])) positions.set(b[y], []);
      positions.get(b[y]).push(y);
    }
    for (; i < endA; i++) {
      const available = positions.get(a[i]);
      while (available?.length && available.at(-1) < j) available.pop();
      if (available?.length) {
        const y = available.pop();
        pairs.push([i, y]);
        j = y + 1;
      }
    }
  } else if (height && width) {
    const lengths = new Uint32Array((height + 1) * stride);
    for (let x = endA - 1; x >= i; x--) {
      for (let y = endB - 1; y >= j; y--) {
        const k = (x - i) * stride + y - j;
        lengths[k] = a[x] === b[y] ? 1 + lengths[k + stride + 1] : Math.max(lengths[k + stride], lengths[k + 1]);
      }
    }
    let k = 0;
    while (i < endA && j < endB) {
      if (a[i] === b[j]) { pairs.push([i++, j++]); k += stride + 1; }
      else if (lengths[k + stride] >= lengths[k + 1]) { i++; k += stride; }
      else { j++; k++; }
    }
  }
  while (endA < a.length) pairs.push([endA++, endB++]);
  return pairs;
}

// Repeated lines are reliable anchors only if the matched sequence puts them
// in the same place when read from either end.
function uniquePositions(lines, matched) {
  let left = 0, right = lines.length;
  const first = matched.map(line => {
    while (lines[left] !== line) left++;
    return left++;
  });
  for (let i = matched.length - 1; i >= 0; i--) {
    do { right--; } while (lines[right] !== matched[i]);
    if (first[i] !== right) first[i] = -1;
  }
  return first;
}

export function mapResults(segments, proposedText) {
  const entries = segments.flatMap(s => s.stable ?? [s.conflict]);
  const stable = segments.flatMap(s => s.stable ?? []), proposed = linesOf(proposedText);
  const matched = alignTokens(stable, proposed, true).map(([i]) => stable[i]);
  const oldPositions = uniquePositions(stable, matched), newPositions = uniquePositions(proposed, matched);
  const anchors = new Map();
  for (let i = 0; i < matched.length; i++) {
    if (oldPositions[i] >= 0 && newPositions[i] >= 0) anchors.set(oldPositions[i], newPositions[i]);
  }

  const cards = [], outside = [];
  let start = 0, next = 0, stableIndex = 0;
  for (let end = 0; end <= entries.length; end++) {
    if (end < entries.length && typeof entries[end] !== "string") continue;
    const anchor = end === entries.length ? proposed.length : anchors.get(stableIndex++);
    if (anchor === undefined) continue;
    if (end > start) {
      const gap = entries.slice(start, end);
      const blocks = gap.filter(entry => typeof entry !== "string");
      if (blocks.length) {
        const version = key => gap.flatMap(entry => typeof entry === "string" ? [entry] : entry[key]);
        const result = proposed.slice(next, anchor);
        cards.push({ ours: version("ours"), theirs: version("theirs"), base: blocks.every(b => b.base !== null) ? version("base") : null,
          result, start: next, end: anchor, sure: gap.length === 1, count: blocks.length });
        for (const line of result) outside.push(line);
      } else {
        for (const line of gap) outside.push(line);
      }
    }
    if (end < entries.length) outside.push(entries[end]);
    start = end + 1;
    next = anchor + 1;
  }
  return { cards, outside: outside.length ? outside.join("\n") + "\n" : "" };
}

export const tokenize = text => text.match(/[\p{L}\p{M}\p{N}_$]+|\s+|[^\s]/gu) ?? [];
const word = /^[\p{L}\p{M}\p{N}_$]+$/u;

export function resultOrigins(card) {
  let result = tokenize(card.result.join("\n")), ours = tokenize(card.ours.join("\n")), theirs = tokenize(card.theirs.join("\n"));
  let taskMatches = alignTokens(result, ours), mainMatches = alignTokens(result, theirs);
  const byLine = !taskMatches || !mainMatches;
  if (byLine) {
    result = card.result; ours = card.ours; theirs = card.theirs;
    taskMatches = alignTokens(result, ours, true);
    mainMatches = alignTokens(result, theirs, true);
  }
  const base = card.base && (byLine ? card.base : tokenize(card.base.join("\n")));
  const taskBase = alignTokens(ours, base ?? theirs), mainBase = alignTokens(theirs, base ?? ours);
  const side = (tokens, matches, original) => {
    const kept = new Set(matches.map(([, j]) => j)), existed = new Set(original?.map(([i]) => i));
    return tokens.map((text, i) => ({ text, kept: kept.has(i), added: !!original && !existed.has(i) }));
  };
  const task = new Set(taskMatches.map(([i]) => i)), main = new Set(mainMatches.map(([i]) => i));
  return {
    ours: side(ours, taskMatches, taskBase), theirs: side(theirs, mainMatches, mainBase),
    result: result.map((text, i) => {
      if (task.has(i)) return { text, origin: main.has(i) ? "both" : "task" };
      if (main.has(i)) return { text, origin: "main" };
      return { text, origin: text.trim() ? "new" : "" };
    }),
    byLine, exact: card.base !== null && !byLine && !!taskBase && !!mainBase,
  };
}

function list(tokens) {
  const words = [...new Set(tokens.map(t => t.text).filter(text => word.test(text)))];
  if (words.length > 6) return words.slice(0, 6).join(", ") + " and " + (words.length - 6) + " more";
  return new Intl.ListFormat("en", { style: "long", type: "conjunction" }).format(words);
}

export function conflictSentence(card, origins = resultOrigins(card)) {
  const fallback = "Rewrote this part; compare the versions below.";
  if (!card.sure || !origins.exact) return fallback;
  const task = origins.ours.filter(t => t.added && t.text.trim()), main = origins.theirs.filter(t => t.added && t.text.trim());
  if (!task.length && !main.length) return fallback;
  const omitted = [...task, ...main].filter(t => !t.kept);
  const addition = (who, tokens) => who + " added " + (list(tokens) || "punctuation");
  const leftOut = tokens => list(tokens) ? " (" + list(tokens) + ")" : "";
  let sentence;
  const result = card.result.join("\n"), ours = card.ours.join("\n"), theirs = card.theirs.join("\n");
  if (result === ours && result !== theirs) {
    sentence = "Kept this task's version" + (omitted.length ? "; main's change" + leftOut(omitted) + " was left out" : "");
  } else if (result === theirs && result !== ours) {
    sentence = "Kept the newer work on main" + (omitted.length ? "; the task's change" + leftOut(omitted) + " was left out" : "");
  } else if (!omitted.length && task.length && main.length) {
    sentence = "Kept both: " + addition("the task", task) + "; " + addition("main", main);
  } else {
    const keptTask = task.some(t => t.kept), keptMain = main.some(t => t.kept);
    sentence = keptTask && keptMain ? "Kept parts of both versions" : keptTask ? "Kept changes from this task" : keptMain ? "Kept changes from main" : "Replaced this part";
    if (omitted.length) sentence += "; left out " + (list(omitted) || "punctuation");
  }
  const fresh = origins.result.filter(t => t.origin === "new");
  if (fresh.length) sentence += " and wrote new text that is in neither version" + (list(fresh) ? ": " + list(fresh) : "");
  return sentence + ".";
}
