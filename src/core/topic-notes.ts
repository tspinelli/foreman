import { markdown, withLock } from './files.ts';
import { noteSettingsPath } from './note-usage.ts';
import type { ForemanStore } from './store.ts';

const topics = [
  ['ui', 'UI', 'How do pages, navigation, styling, and accessibility work?', /src\/ui|\b(?:ui|screen|button|css|sidebar|layout|keyboard|page)\b/gi],
  ['worker-landing', 'Worker and landing', 'How do task runs, worktrees, branches, and landing work?', /src\/worker|\b(?:worker|worktree|landing|git|branch|queue|prompt|task state)\b/gi],
  ['checks-reviews', 'Checks and reviews', 'How do check gates, findings, reviews, and retry decisions work?', /\b(?:check|review|critic|security|gate|finding|retry)\b/gi],
  ['tests', 'Tests', 'How do fixtures, test commands, and test isolation work?', /test\/|\b(?:test|scenario|fixture|assertion)\b/gi],
  ['integrations', 'Integrations', 'How do Jira, Telegram, tickets, and external services connect?', /src\/integrations|\b(?:jira|telegram|ticket|integration|webhook)\b/gi],
  ['settings', 'Settings', 'Where do project settings, models, effort levels, and defaults come from?', /\b(?:settings|configuration|model|effort|default)\b/gi],
  ['project', 'Project conventions', 'What project behavior and conventions apply across areas?', /$^/g],
] as const;
export const taskNote = (file: string) => /^[a-z0-9-]+-\d[\d-]*-facts\.md$/i.test(file);
const topicFile = (topic: typeof topics[number]) => 'topic-' + topic[0] + '.md';
const topicStart = (topic: typeof topics[number]) => markdown({ description: topic[2] }, '# ' + topic[1] + '\n');
function topicFor(text: string) {
  let choice: typeof topics[number] = topics[6], best = 0;
  for (const topic of topics) {
    const score = [...text.matchAll(topic[3])].length;
    if (score > best) { choice = topic; best = score; }
  }
  return choice;
}

export async function saveTopicLearnings(store: ForemanStore, project: string, learned: string[], plan: string) {
  if (!learned.length) return;
  await withLock(await noteSettingsPath(store, project), async () => {
    const notes = new Map((await store.listNotes(project, false)).map(n => [n.file, n.content]));
    const normalize = (text: string) => text.trim().replace(/^[-*]\s*/, '').replace(/\s+/g, ' ').toLowerCase();
    const existing = new Set([...notes.values()].flatMap(text => text.split('\n').map(normalize)));
    const additions = new Map<typeof topics[number], string[]>();
    let count = 0;
    for (const item of learned) {
      const text = item.trim().replace(/\s+/g, ' ');
      if (!text || existing.has(normalize(text))) continue;
      existing.add(normalize(text));
      let topic = topicFor(text);
      if (topic === topics[6]) topic = topicFor(plan);
      const group = additions.get(topic) ?? [];
      group.push('- ' + text); additions.set(topic, group);
      if (++count === 5) break;
    }
    for (const [topic, lines] of additions) {
      const file = topicFile(topic), previous = notes.get(file);
      await store.writeNote(project, file, (previous ?? topicStart(topic)).trimEnd() + '\n\n' + lines.join('\n') + '\n', previous ?? '');
    }
  });
}
