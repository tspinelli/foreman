// @related-folder src/ui/
// @related-folder src/server/
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';

const ui = new URL('../src/ui/', import.meta.url);
const project = 'field-guide', task = 'field-0001';
const projectPath = '/api/projects/' + project;
const taskPath = '/api/tasks/' + task;

// Read only the address argument. Skip quoted strings and balance interpolation,
// parentheses and brackets so commas inside expressions do not split the call.
function expressionEnd(source: string, start: number, stops: string): number {
  for (let i = start; i < source.length; i++) {
    const char = source[i];
    if (stops.includes(char)) return i;
    if (char === '"' || char === "'" || char === '`') {
      for (i++; i < source.length && source[i] !== char; i++) {
        if (source[i] === '\\') i++;
        else if (char === '`' && source.startsWith('${', i)) i = expressionEnd(source, i + 2, '}');
      }
    } else if (char === '(' || char === '[' || char === '{') {
      i = expressionEnd(source, i + 1, char === '(' ? ')' : char === '[' ? ']' : '}');
    }
  }
  throw new Error('Unterminated API expression near ' + source.slice(start, start + 80));
}

function literals(expression: string) {
  const values: string[] = [];
  for (let i = 0; i < expression.length; i++) {
    if (!['"', "'", '`'].includes(expression[i])) continue;
    // Only consume the first quoted token, even when the expression continues.
    let close = i + 1;
    for (; close < expression.length && expression[close] !== expression[i]; close++) {
      if (expression[close] === '\\') close++;
      else if (expression[i] === '`' && expression.startsWith('${', close))
        close = expressionEnd(expression, close + 2, '}');
    }
    values.push(expression.slice(i + 1, close));
    i = close;
  }
  return values;
}

function expand(template: string, samples: Record<string, string[]> = {}): string[] {
  let paths = [''];
  for (;;) {
    const start = template.indexOf('${');
    const prefix = start < 0 ? template : template.slice(0, start);
    paths = paths.map(path => path + prefix);
    if (start < 0 || prefix.includes('?')) return paths.map(path => path.split('?')[0]);
    const end = expressionEnd(template, start + 2, '}');
    const key = template.slice(start + 2, end);
    paths = paths.flatMap(path => {
      const choices = samples[key] ?? (key.includes(' ? ') ? literals(key)
        : /^(?:encodeURIComponent\(.+\)|[\w.]+)$/.test(key)
          ? [/^\/api\/(?:projects|notes)\/$/.test(path) ? project : task] : []);
      assert.ok(choices.length, 'Provide a demo value for ' + key);
      return choices.map(value => path + value);
    });
    template = template.slice(end + 1);
  }
}

function uiRoutes(file: string, source: string, waiting: string) {
  const assignments = (name: string, from = source) => {
    const definitions = [...from.matchAll(new RegExp('(?:^|\\s)' + name + ' = ([^;\\n]+)', 'gm'))];
    assert.ok(definitions.length, file + ' needs a source binding for ' + name);
    return definitions.flatMap(definition => literals(definition[1])).filter(path => path.startsWith('/api') || path.startsWith('/p'));
  };
  const samples: Record<string, string[]> = {};
  if (file === 'page-tickets.js') {
    samples['this.base'] = assignments('this\\.base').flatMap(value => expand(value));
    samples['this.apiPath'] = assignments('this\\.apiPath').flatMap(value => {
      if (value === '/api') return samples['this.base'].map(base => value + base);
      return expand(value);
    });
  }
  if (file === 'app.js') {
    samples['button.dataset.cliAction'] = [...source.matchAll(/data-cli-action="([\w-]+)"/g)].map(match => match[1]);
    samples['button.dataset.selfUpdate'] = ['check', 'apply', 'restart', 'dismiss', 'go-back'];
    samples.action = ['diagnose', 'repair', 'finish'];
  }
  if (file === 'features.js' || file === 'page-feature-finish.js') samples.action = ['finish', 'abandon', 'try'];
  if (file === 'page-context.js') samples.action = ['approve', 'reject'];
  if (file === 'chat.js') {
    samples.base = assignments('base').flatMap(value => expand(value, { 'encodeURIComponent(id)': [value.startsWith('/api/tasks/') ? task : project] }));
    samples['apply.dataset.index'] = ['0'];
  }
  if (file === 'page-project-chat.js') samples.base = assignments('base').flatMap(value => expand(value));
  if (file === 'page-usage.js') {
    samples.projectPath = assignments('projectPath').flatMap(value => expand(value));
    samples.action = ['apply', 'undo', 'dismiss'];
  }
  if (file === 'diff.js') samples['url || `/api/tasks/${encodeURIComponent(taskId)}/diff`'] = [taskPath + '/diff', projectPath + '/chat/diff'];

  return [...source.matchAll(/\bapi\s*\(/g)].flatMap(call => {
    if (/\bfunction\s*$/.test(source.slice(0, call.index))) return [];
    const start = call.index + call[0].length;
    const end = expressionEnd(source, start, ',)');
    const address = source.slice(start, end).trim();
    const options = source.slice(end).match(/^,\s*\{\s*method:\s*([^,\n}]+)/)?.[1];
    if (source[end] === ',') assert.ok(options, `${file}: resolve the HTTP method for api(${address})`);
    const method = options ? literals(options) : ['GET'];
    const prefix = source.slice(0, start);
    const bound = (name: string) => assignments(name, prefix).flatMap(value => expand(value));
    let routes: string[] = [];
    if (address.startsWith('`')) routes = expand(address.slice(1, -1), samples);
    else if (/^["']/.test(address)) {
      const [path] = literals(address);
      const suffix = address.slice(path.length + 2).trim();
      if (!suffix || path.includes('?') || suffix.startsWith('+ (group ?')) routes = [path];
      else if (suffix.startsWith('+ encodeURIComponent(')) routes = [path + task];
      else if (suffix === '+ button.dataset.cliAction') routes = samples['button.dataset.cliAction'].map(action => path + action);
    } else if (/^(?:id === |project \? )/.test(address)) routes = literals(address).filter(path => path.startsWith('/api'));
    else if (file === 'app.js' && address === 'url') routes = bound('url');
    else if (file === 'page-task.js' && /^url \+ "(?:\?" \+ flags|\?view=project")$/.test(address)) {
      const binding = prefix.match(/\bconst url = ("[^"]+") \+ encodeURIComponent\(t\.project\);/);
      if (binding) routes = [literals(binding[1])[0] + project];
    }
    else if (file === 'app.js' && address.startsWith('base')) {
      routes = bound('base').flatMap(base => address === 'base + path'
        ? [...source.matchAll(/save\(e\.target, "(\/[^"]+)"/g)].map(match => base + match[1])
        : [base + (literals(address)[0] ?? '')]);
    } else if (address === 'item.action.post') routes = [...waiting.matchAll(/post: `([^`]+)`/g)].flatMap(match => expand(match[1], { id: [project] }));
    else if (address === 'button.dataset.url') routes = [...source.matchAll(/this\.companionFiles\([^\n]*?, (`\/api[^\n]+?`)/g)]
      .flatMap(match => expand(match[1].slice(1, -1)));
    else if (file === 'page-project-settings.js' && /^url(?: \+ "\?[^"]*")?$/.test(address)) {
      const suffix = prefix.includes('function mountTestIsolation')
        ? source.match(/mountTestIsolation\(.*?, url \+ "([^"]+)"\)/)?.[1] : '';
      assert.notEqual(suffix, undefined, 'resolve the isolation panel URL from its caller');
      routes = bound('url').map(path => path + suffix);
    } else if (address === 'mapUrl' || address === 'mapUrl + button.dataset.map')
      routes = bound('mapUrl').flatMap(path => address === 'mapUrl' ? [path]
        : [...source.matchAll(/data-map="([^"]*)"/g)].map(match => path + match[1]));
    else if (address === 'routingUrl') routes = bound('routingUrl');
    else if (file === 'page-models.js' && address.startsWith('base'))
      routes = bound('base').flatMap(path => address === 'base' ? [path] : address === 'base + "/auto"' ? [path + '/auto']
        : ['apply', 'dismiss', 'undo'].map(action => path + '/' + action));
    else if (address === 'base' && samples.base) routes = samples.base;
    else if (address === 'projectPath') routes = samples.projectPath;
    else if (file === 'decisions.js' && /^decisionsUrl\((?:project|task\.project)\)(?: \+ "\?task=" \+ encodeURIComponent\(task\.id\))?$/.test(address)) {
      routes = literals(source.match(/function decisionsUrl\(project\) \{\s*return (`[^`]+`);/)?.[1] ?? '');
    }
    else if (file === 'page-notes.js' && address === 'endpoint') routes = bound('endpoint');
    else if (file === 'page-notes.js' && address.startsWith('endpoint +')) {
      const path = bound('endpoint').at(-1)!;
      return ['DELETE', 'PATCH', 'POST'].flatMap(verb => (verb === 'POST' ? ['/refresh', '/summarise'] : [''])
        .map(suffix => ({ method: verb, path: path + suffix })));
    } else if (file === 'suggested-tasks.js') {
      const key = 'key ? "/" + encodeURIComponent(key) : ""';
      routes = assignments('path').flatMap(value => [
        ...expand(value, { scope: ['tasks'], 'encodeURIComponent(id)': [task], kind: ['research', 'options'], [key]: [''] }),
        ...expand(value, { scope: ['tasks'], 'encodeURIComponent(id)': [task], kind: ['review', 'chat'], [key]: ['/sample'] }),
        ...expand(value, { scope: ['projects'], 'encodeURIComponent(id)': [project], kind: ['chat'], [key]: ['/sample'] }),
      ]);
      if (address === 'path') routes.push(taskPath + '/option-task', ...[taskPath, projectPath].map(path => path + '/chat/suggestions/sample/0'));
      else assert.equal(address, 'this.path');
    }
    assert.ok(routes.length && method.length, `${file}: resolve api(${address}) and its HTTP method`);
    return routes.flatMap(route => expand(route, samples).flatMap(path => method.map(method => ({ method, path }))));
  });
}

// Read the actual dispatch predicates so this test can check mutating routes
// without starting builds, opening folders, or making external requests.
function serverRoutes(source: string, handlers: Record<string, string>) {
  const routes: ((path: string, method: string) => boolean)[] = [];
  const add = (outer: string, inner = 'true') => {
    const predicate = new Function('path', 'method', `
      let match;
      if (!(${outer})) return false;
      const action = path.startsWith('/api/self-update/') ? path.slice('/api/self-update/'.length) : match?.[path.includes('/sources') ? 3 : 2];
      const [, id, slug] = match ?? [];
      return Boolean(${inner});
    `) as (path: string, method: string) => boolean;
    routes.push(predicate);
  };
  for (const [, dispatch, name] of source.matchAll(/^    if \((path\.endsWith\('[^']+'\)) && await (\w+Routes)\(store, req, res, path, url\.searchParams\)\) return;/gm)) {
    const handler = handlers[name];
    if (!handler) continue;
    for (const [, path, denied] of handler.matchAll(/if \((path === '[^']+')\) \{\s*if \(req\.(method !== '[A-Z]+')\) throw /g))
      add(`${dispatch} && ${path}`, `!(${denied})`);
    const projectRoute = /const match = (\/[^\n]+\/)\.exec\(path\);/.exec(handler);
    if (!projectRoute) continue;
    for (const [, guard] of handler.slice(projectRoute.index).matchAll(/\bif \(req\.(method === '[A-Z]+')\)/g))
      add(`${dispatch} && ${projectRoute[1]}.test(path)`, guard);
  }
  const sourceRoute = source.match(/^    const sourceRoute = (path\.match\([^\n]+\));/m)?.[1];
  for (const block of source.split(/(?=^    if \()/m)) {
    const outer = block.match(/^    if \(((?:[^\n]+?))\) (?:\{|return )/)?.[1];
    const predicate = outer === 'sourceRoute' && sourceRoute ? '(match = ' + sourceRoute + ')' : outer;
    if (!predicate || !predicate.includes('path') || predicate.startsWith('!path')) continue;
    if (predicate.includes('method') && !predicate.includes('startsWith')) {
      add(predicate);
      continue;
    }
    const guards = [...block.matchAll(/(?:^      |\{ )if \(([^\n]+?)\) (return |\{|throw )/gm)];
    for (const [, condition, effect] of guards) {
      if (condition.includes('method') || predicate.includes('self-update') && condition.startsWith('action ==='))
        add(predicate, effect === 'throw ' ? '!(' + condition + ')' : condition);
    }
  }
  return routes;
}

test('every UI api call matches a server route and HTTP method', async () => {
  const [app, waiting, decisions, lowRisk] = await Promise.all(['app.ts', 'waiting.ts', 'decisions.ts', 'low-risk.ts'].map(file =>
    readFile(new URL('../src/server/' + file, import.meta.url), 'utf8')));
  const matches = serverRoutes(app, { decisionRoutes: decisions, lowRiskRoutes: lowRisk });
  const missing = new Set<string>();
  for (const file of (await readdir(ui)).filter(file => file.endsWith('.js'))) {
    for (const { method, path } of uiRoutes(file, await readFile(new URL(file, ui), 'utf8'), waiting)) {
      if (!path.startsWith('/api/') || !matches.some(route => route(decodeURIComponent(path), method)))
        missing.add(`${file}: ${method} ${path}`);
    }
  }
  assert.deepEqual([...missing], [], 'UI calls without a server route for their HTTP method');
});
