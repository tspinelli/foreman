import test from 'node:test';
import assert from 'node:assert/strict';
import type { Project } from '../src/core/types.ts';
import { sensitivePath } from '../src/worker/config.ts';

const project: Project = { id: 'db-manager', name: 'DB Manager', repo: '', subdir: '', setup: '', checks: [], agent: 'codex', rules: '' };

test('empty sensitive list uses the built-in defaults', () => {
  const withEmptyList = { ...project, gates: { sensitive: [] } };
  assert.equal(sensitivePath(withEmptyList, 'src/auth/login.ts'), true);
  assert.equal(sensitivePath(withEmptyList, 'package.json'), true);
});
