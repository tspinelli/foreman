import { knowledgeIndex } from '../src/core/knowledge.ts';
import { ForemanStore } from '../src/core/store.ts';

if (!process.env.FOREMAN_DATA) throw new Error('Set FOREMAN_DATA to the folder containing your Foreman projects.');
const store = new ForemanStore(process.env.FOREMAN_DATA);
const started = performance.now();
const projects = await store.listProjects();
for (const project of projects) {
  const index = await knowledgeIndex(store, project.id, true);
  console.log(project.name + ': ' + index.passages.length + ' passages');
}
console.log('Rebuilt ' + projects.length + ' project indexes in ' + Math.round(performance.now() - started) + ' ms.');
