import type { Project } from './types.ts';

export interface IsolationEvidence {
  file: string;
  at: number;
  task: string;
  test: string;
  failure: string;
}

export type IsolationRecord = IsolationEvidence & { learned: boolean };
const lifetime = 3 * 24 * 60 * 60 * 1000;

export function recentIsolation(project: Project, now = Date.now()) {
  return (project.test_isolation ?? []).filter(entry => now < entry.at + lifetime);
}

export function learnedIsolation(project: Project, now = Date.now()) {
  return recentIsolation(project, now).filter(entry => entry.learned)
    .map(entry => ({ ...entry, expires: entry.at + lifetime }));
}

export function isolationFiles(project: Project, learned = true) {
  return [...new Set([...(project.gates?.tests_alone ?? []), ...(learned ? learnedIsolation(project).map(entry => entry.file) : [])])].sort();
}
