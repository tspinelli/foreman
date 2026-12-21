const marker = /^(?:[-*]|\d+\.)(?:\s+|$)|^•\s*/;
const reference = /\b(?:[A-Z][A-Z0-9_]*-\d+|[a-z][a-z0-9]*-\d{4,})\b/g;
const pathStart = /(?:^|[\s("'\[])(?:\.{1,2}|~|[A-Za-z]:)?[/\\][\w.-]/;
const pathParts = /[\w.-]+(?:[/\\][\w.-]+)+/g;
const internal = /`|\b[\w.-]+\.(?:[cm]?[jt]sx?|jsonc?|ya?ml|toml|ini|conf|config|cfg|env|xml|plist|pbxproj|sh|bash|zsh|py|rb|go|rs|swift|sql|html|css|vue|php|java|kt|c|cpp|h|lock|md|txt)\b/i;
const identifier = /\b(?!(?:iPhone|iPad|iOS|macOS|iCloud|eBird|iBird)\b)(?:[a-zA-Z]\w*_[a-zA-Z0-9]+|[a-z][a-z0-9]*[A-Z]\w*)\b/;

export function noteLines(text) {
  const lines = text.split(/\r\n?|\n/).map(line => line.trim());
  const paragraphs = [];
  let current = "";
  for (const [index, line] of lines.entries()) {
    const marked = marker.test(line);
    const heading = !marked && (line.endsWith(":") ||
      (line.split(/\s+/).length <= 4 && !/[.!?,;]$/.test(line) && marker.test(lines[index + 1] || "")));
    if (!line || marked || heading) {
      if (current) paragraphs.push(current);
      current = "";
    }
    if (line && !heading) current = [current, line.replace(marker, "")].filter(Boolean).join(" ");
  }
  if (current) paragraphs.push(current);
  return paragraphs.map(paragraph => paragraph.replace(reference, "").replace(/\(\s*\)|\[\s*\]/g, "")
    .replace(/\s+/g, " ").replace(/\s+([,.!?;:])/g, "$1").trim())
    .flatMap(paragraph => paragraph.split(/(?<=[.!?])\s+(?=\p{Lu})/u))
    .filter(sentence => sentence && !/^[.!?]+$/.test(sentence))
    .map(sentence => /[.!?]$/.test(sentence) ? sentence : sentence + ".");
}

export function notesProblems(lines) {
  return lines.filter(line => internal.test(line) || identifier.test(line) || pathStart.test(line) ||
    line.match(pathParts)?.some(path => /\.\w/.test(path) || (path.split(/[/\\]/).length >= 3 && /[a-z]/.test(path))));
}

export function notesEntry(build, text, now = new Date(), timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone) {
  const parts = new Intl.DateTimeFormat("en", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(now);
  const part = type => parts.find(item => item.type === type)?.value;
  const date = `${part("year")}-${part("month")}-${part("day")}`;
  return { build, date, notes: noteLines(text) };
}
