import { execFile } from 'node:child_process';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { delimiter as pathDelimiter, dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { secretPatterns } from '../core/secrets.ts';
import { blocked } from './research-files.ts';

const exec = promisify(execFile);
// A suffix of # takes attached digits, + takes an attached value and = takes a long option value.
const patch = '--stat --shortstat --numstat --name-only --name-status --diff-filter= -U# -M --no-patch';
const history = `-# -n# --max-count= --skip= --since= --until= --after= --before= --author= --committer= --grep= -i --all-match --invert-grep -E -F --merges --no-merges --first-parent --ancestry-path --all --tags --branches --remotes
  --simplify-by-decoration --oneline --format= --pretty= --date= --decorate --graph --reverse --topo-order --date-order --abbrev-commit --no-abbrev --left-right --cherry-pick -S+ -G+ -p --patch -s ${patch}`;
const refList = '--contains --contains= --no-contains --no-contains= --merged --merged= --no-merged --no-merged= --points-at= --sort= --format=';
const options = {
  log: history,
  show: history,
  'rev-list': history + ' --count',
  diff: patch + ' -w -b --word-diff --merge-base',
  blame: '-L -L+ -w -M -C -s -e -l -t --porcelain --line-porcelain --date= --root',
  grep: '-n -i -w -v -l -L -c -h -H -I -E -F -P -e -A# -B# -C# --max-depth= --name-only --count --heading --break --all-match --and --or --not',
  tag: '-l --list -n# ' + refList,
  branch: '-a -r -v -vv ' + refList,
  'ls-tree': '-r -t -d -l --long --name-only --name-status --full-tree --abbrev',
  'cat-file': '-t -s -e -p',
  describe: '--tags --all --long --abbrev= --exact-match --contains --always --match= --exclude= --first-parent --candidates=',
  'merge-base': '--is-ancestor --all --octopus --fork-point --independent',
};
type Command = keyof typeof options;

function optionAllowed(command: Command, arg: string) {
  return options[command].split(/\s+/).some(rule => {
    const end = rule.at(-1);
    if (end === '=') return arg.startsWith(rule);
    if (end !== '#' && end !== '+') return arg === rule;
    const prefix = rule.slice(0, -1);
    const value = arg.slice(prefix.length);
    return arg.startsWith(prefix) && (end === '#' ? /^\d+$/.test(value) : value.length > 0);
  });
}

const gitOptions = [
  '--no-pager', '--no-optional-locks', '--no-replace-objects',
  '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null',
  '-c', 'log.showSignature=false', '-c', 'log.follow=false', '-c', 'format.pretty=medium',
  '-c', 'gpg.program=/usr/bin/false', '-c', 'gpg.ssh.program=/usr/bin/false', '-c', 'gpg.x509.program=/usr/bin/false',
  '-c', 'protocol.allow=never', '-c', 'diff.submodule=short', '-c', 'grep.fallbackToNoIndex=false', '-c', 'blame.ignoreRevsFile=',
];
const extraPrivate = ['.git', '.ssh', '.aws', 'node_modules', '.npmrc', '.pypirc', '*credentials*', 'auth.json', 'hosts.yml', '.docker', 'token.json', 'tokens.json', 'docs/agent-handoff.md'];
const globLiteral = (path: string) => path.replace(/[\\*?[\]]/g, '\\$&');
const excludes = (pattern: string) => [`:(top,exclude,icase,glob)**/${pattern}`, `:(top,exclude,icase,glob)**/${pattern}/**`];

async function pinnedRepository(worktree: string, commonDir: string) {
  const refusal = () => new Error("This task's Git folder points somewhere else, so the git tool will not read it.");
  const common = await realpath(commonDir).catch(() => { throw refusal(); });
  const dotGit = join(worktree, '.git');
  const gitDir = await (async () => {
    const entry = await lstat(dotGit);
    if (entry.isDirectory()) {
      if (await realpath(dotGit) === common) return common;
    } else if (entry.isFile()) {
      const target = /^gitdir: ([^\r\n]+)[\r\n]*$/.exec(await readFile(dotGit, 'utf8'))?.[1];
      if (target) {
        const folder = await realpath(resolve(worktree, target));
        if (dirname(folder) === join(common, 'worktrees') && (await lstat(folder)).isDirectory()) return folder;
      }
    }
    throw refusal();
  })().catch(() => { throw refusal(); });
  const objects = join(common, 'objects');
  const exists = (path: string) => lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw refusal();
  });
  for (const path of [objects, join(objects, 'pack')]) {
    if (path !== objects && !await exists(path)) continue;
    const actual = await realpath(path).catch(() => { throw refusal(); });
    const fromCommon = relative(common, actual);
    if (fromCommon === '..' || fromCommon.startsWith('..' + sep) || isAbsolute(fromCommon)) throw refusal();
  }
  for (const name of ['alternates', 'http-alternates']) {
    if (await exists(join(objects, 'info', name))) throw new Error("This task's repository uses alternate Git objects, so the git tool will not read it.");
  }
  return { GIT_DIR: gitDir, GIT_COMMON_DIR: common, GIT_OBJECT_DIRECTORY: objects, GIT_WORK_TREE: worktree };
}

/** Run only committed-history queries. */
export async function researchGit(cwd: string, args: string[], withheld: string[] = [], commonDir?: string) {
  if (!Array.isArray(args) || args.some(arg => typeof arg !== 'string' || arg.includes('\0'))) throw new Error('Supply Git arguments as a list of strings.');
  const [name, ...input] = args;
  if (!Object.hasOwn(options, name)) throw new Error(name ? `Git ${name} is not allowed. Agents can only read history.` : 'Supply a read-only Git subcommand.');
  const command = name as Command;
  const privatePaths = withheld.map(path => posix.normalize(path).replace(/\/$/, '').toLowerCase());
  const isPrivate = (value: string) => {
    const path = posix.normalize(value.replaceAll('\\', '/')).toLowerCase();
    return blocked(path) || privatePaths.some(name => (`/${path}/`).includes(`/${name}/`));
  };
  const check = (value: string) => {
    for (const part of value.split(/[:=]/)) {
      if (isPrivate(part)) throw new Error('That path is private and is not available to research.');
    }
  };
  const filterTree = (output: string, prefix: string) => output.split('\n').filter(line => {
    const name = line.slice(line.lastIndexOf('\t') + 1).replace(/\/$/, '');
    return !name || (!name.startsWith('"') && !/[:=\\]/.test(name) && !isPrivate(posix.join(prefix, name)));
  }).join('\n');
  const pathArgument = (path: string) => {
    check(path);
    const normal = posix.normalize(path);
    if (!path || path.startsWith(':') || /[:=\\]/.test(path) || posix.isAbsolute(normal) || normal === '..' || normal.startsWith('../')) {
      throw new Error('Use a path relative to the repository, without Git pathspec magic.');
    }
    return normal;
  };
  // Match private path components at all depths. Keep names with ambiguous separators out of bulk output too.
  const guarded = [...secretPatterns, ...extraPrivate, ...privatePaths.map(globLiteral), '*[:=]*', '*[\\\\]*'].flatMap(excludes);

  const delimiter = input.indexOf('--');
  const before = delimiter === -1 ? input : input.slice(0, delimiter);
  const paths = delimiter === -1 ? [] : input.slice(delimiter + 1).map(pathArgument);
  const flags: string[] = [];
  const operands: string[] = [];
  for (let i = 0; i < before.length; i++) {
    const arg = before[i];
    check(arg);
    if (!arg.startsWith('-')) { operands.push(arg); continue; }
    if (!optionAllowed(command, arg)) throw new Error(`Option ${arg.split('=')[0]} is not allowed for git ${command}.`);
    if (/^--(?:format|pretty)=/.test(arg)) {
      const value = arg.slice(arg.indexOf('=') + 1);
      if (/%[+ -]?G|%\(\*?(?:signature|raw)/.test(value)) throw new Error('Git signature checks and raw ref contents are not available to research.');
      if (command !== 'tag' && command !== 'branch' && !/^(?:oneline|short|medium|full|fuller|reference|raw)$|^(?:t?format):/.test(value)) {
        throw new Error('Use a built-in Git format or a format starting with format: or tformat:.');
      }
    }
    if (/^--sort=-?\*?(?:signature|raw)/.test(arg)) throw new Error('That Git sort field is not available to research.');
    flags.push(arg);
    if ((command === 'grep' && arg === '-e') || (command === 'blame' && arg === '-L')) {
      const value = before[++i];
      if (!value) throw new Error(`Supply a value after ${arg}.`);
      check(value);
      flags.push(value);
    }
  }

  const signal = AbortSignal.timeout(30_000);
  const env = {
    PATH: process.env.PATH?.split(pathDelimiter).filter(isAbsolute).join(pathDelimiter) || undefined,
    HOME: process.env.HOME,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', GIT_PAGER: 'cat',
    ...(commonDir ? await pinnedRepository(cwd, commonDir) : {}),
  };
  const run = async (argv: string[], treeListing = false) => (await exec('git', [
    ...gitOptions, ...(treeListing ? ['-c', 'core.quotePath=false'] : []), ...argv,
  ], { cwd, env, signal, maxBuffer: 1_000_000 })).stdout;
  const treePath = async (ref: string) => {
    const colon = ref.indexOf(':');
    if (colon === -1) return;
    const type = await run(['cat-file', '-t', ref]).catch(() => {
      throw new Error('Git could not read that history. Check the arguments and try again.');
    });
    if (type === 'tree\n') return ref.slice(colon + 1);
  };
  const revision = async (ref: string, peel = '^{commit}') => {
    if (!ref || ref.includes(':') || ref.includes('@{')) throw new Error('Choose a committed revision, such as HEAD or a release tag.');
    const hash = await run(['rev-parse', '--verify', '--end-of-options', ref + peel]).catch(() => '');
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})\n$/.test(hash)) throw new Error('Choose a committed revision, such as HEAD or a release tag.');
    return hash.trimEnd();
  };
  const object = async (operand: string) => {
    const colon = operand.indexOf(':');
    if (colon === -1) {
      const hash = await revision(operand, '');
      await revision(hash);
      return hash; // Preserve annotated tags for show and cat-file.
    }
    const ref = await revision(operand.slice(0, colon));
    const path = pathArgument(operand.slice(colon + 1));
    return ref + ':' + (path === '.' ? '' : path);
  };
  const range = async (operand: string, negation: boolean) => {
    if (operand.startsWith('^') && negation) return '^' + await revision(operand.slice(1));
    const dots = operand.match(/^(.*?)\.{2}(\.?)(.*?)$/);
    if (!dots) return revision(operand);
    const [left, right] = await Promise.all([revision(dots[1] || 'HEAD'), revision(dots[3] || 'HEAD')]);
    return left + '..' + dots[2] + right;
  };
  const resolveAll = async (refs: string[], resolveRef: (ref: string) => Promise<string>) => {
    const resolved: string[] = [];
    for (const ref of refs) resolved.push(await resolveRef(ref));
    return resolved;
  };
  const selectsRefs = flags.some(arg => ['--all', '--tags', '--branches', '--remotes'].includes(arg));
  const diffSafety = ['--no-ext-diff', '--no-textconv'];
  const historySafety = [...diffSafety, '--no-notes'];
  // Exclusions must filter diff output without pruning the unscoped history walk.
  const historyWalk = paths.length || flags.includes('--simplify-by-decoration') ? [] : ['--full-history', '--sparse'];
  const pathsWithExclusions = () => ['--', ...paths, ...guarded];
  let argv: string[];
  let gitCommand: Command = command;
  let treePrefix: string | undefined;
  switch (command) {
    case 'diff': {
      if (operands.length !== 2 && (operands.length !== 1 || !operands[0].includes('..'))) {
        throw new Error('Supply two committed revisions or a revision range for git diff.');
      }
      const refs = operands.length === 2 ? await resolveAll(operands, revision) : [await range(operands[0], false)];
      argv = [...diffSafety, ...flags, ...refs, ...pathsWithExclusions()];
      break;
    }
    case 'log':
    case 'rev-list': {
      const refs = await resolveAll(operands, ref => range(ref, true));
      if (!refs.length && !selectsRefs) refs.push(await revision('HEAD'));
      argv = [...(command === 'log' ? historySafety : diffSafety), ...historyWalk, ...flags, ...refs, ...pathsWithExclusions()];
      break;
    }
    case 'show': {
      // Git show can print blobs selected by --all or --tags. The log walker only renders commits.
      if (selectsRefs) gitCommand = 'log';
      const refs = await resolveAll(operands, ref => selectsRefs || ref.includes('..') && !ref.includes(':') ? range(ref, false) : object(ref));
      if (!refs.length && !selectsRefs) refs.push(await revision('HEAD'));
      for (const ref of refs) {
        treePrefix = await treePath(ref);
        if (treePrefix === undefined) continue;
        if (refs.length !== 1) throw new Error('Show one folder at a time.');
      }
      argv = [...historySafety, ...historyWalk, ...(selectsRefs ? ['--no-walk=unsorted', '--patch'] : []), ...flags, ...refs, ...pathsWithExclusions()];
      break;
    }
    case 'blame': {
      if (!paths.length && operands.length) paths.push(pathArgument(operands.pop()!));
      if (paths.length !== 1 || operands.length > 1) throw new Error('Supply one file, with an optional committed revision before --.');
      argv = ['--no-textconv', ...flags, await revision(operands[0] ?? 'HEAD'), '--', paths[0]];
      break;
    }
    case 'grep': {
      if (!flags.includes('-e')) {
        const pattern = operands.shift();
        if (!pattern) throw new Error('Supply search text, optionally with -e before it.');
        flags.unshift('-e', pattern);
      }
      const refs = await resolveAll(operands.length ? operands : ['HEAD'], revision);
      argv = ['--no-textconv', '--no-recurse-submodules', ...flags, ...refs, ...pathsWithExclusions()];
      break;
    }
    case 'cat-file':
      if (flags.length !== 1 || operands.length !== 1 || delimiter !== -1) throw new Error('Supply one of -t, -s, -e or -p and one committed object.');
      argv = [...flags, await object(operands[0])];
      if (flags[0] === '-p') treePrefix = await treePath(argv[1]);
      break;
    case 'ls-tree':
      if (operands.length > 1) throw new Error('Supply one committed revision, then optional paths after --.');
      argv = [...flags, await revision(operands[0] ?? 'HEAD'), '--', ...paths];
      treePrefix = '';
      break;
    case 'tag':
    case 'branch':
      if (delimiter !== -1) throw new Error('Supply ref patterns without a path separator.');
      argv = ['--list', '--sort=refname', ...flags, '--', ...operands];
      break;
    case 'describe':
    case 'merge-base': {
      if (delimiter !== -1) throw new Error('Supply committed revisions without a path separator.');
      const refs = await resolveAll(operands, revision);
      if (command === 'merge-base' && flags.includes('--fork-point') && refs.length) refs[0] = operands[0];
      argv = [...flags, ...refs];
      break;
    }
  }
  try {
    const output = await run([gitCommand, ...argv], treePrefix !== undefined);
    if (treePrefix !== undefined) {
      const headerEnd = command === 'show' && output.startsWith('tree ') ? output.indexOf('\n\n') : -1;
      const entryStart = headerEnd === -1 ? 0 : headerEnd + 2;
      return output.slice(0, entryStart) + filterTree(output.slice(entryStart), treePrefix);
    }
    return command === 'merge-base' && flags.includes('--is-ancestor') ? 'The first revision is an ancestor.' : output;
  } catch (error) {
    if ((error as { code?: unknown }).code === 1) {
      if (command === 'grep') return '';
      if (command === 'merge-base' && flags.includes('--is-ancestor')) return 'The first revision is not an ancestor.';
    }
    if (signal.aborted) throw new Error('Git history took more than 30 seconds. Narrow the query and try again.');
    if ((error as { code?: unknown }).code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw new Error('Git output exceeded 1 MB. Narrow the query and try again.');
    throw new Error('Git could not read that history. Check the arguments and try again.');
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const withheld: string[] = JSON.parse(process.argv[2]);
  const cwd = process.argv[3];
  const projects: Record<string, { repo: string; withheld: string[] }> = JSON.parse(process.argv[4] ?? '{}');
  const commonDir = process.argv[5];
  const ids = Object.keys(projects);
  const tool = {
    name: 'git',
    description: (cwd ? "Read committed Git history in this task's repository. " : 'Read committed Git history. ') +
      (ids.length ? `Use project to read one of these other repositories: ${ids.join(', ')}. ` : '') +
      'Supply Git arguments as separate strings, starting with the subcommand.',
    inputSchema: {
      type: 'object', properties: {
        args: { type: 'array', items: { type: 'string' } },
        ...(ids.length ? { project: { type: 'string', enum: ids } } : {}),
      }, required: ['args'], additionalProperties: false,
    },
  };
  for await (const line of createInterface({ input: process.stdin })) {
    let request: any;
    try {
      request = JSON.parse(line);
      if (request.id === undefined) continue;
      let result;
      if (request.method === 'initialize') result = { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'foreman-research-git', version: '1' } };
      if (request.method === 'ping') result = {};
      if (request.method === 'tools/list') result = { tools: [tool] };
      if (request.method === 'tools/call' && request.params?.name === 'git') {
        try {
          const { args, project } = request.params.arguments ?? {};
          if (project !== undefined && (typeof project !== 'string' || !Object.hasOwn(projects, project))) {
            throw new Error(ids.length ? `You can read only these other projects: ${ids.join(', ')}.` : 'This run has no other projects to read.');
          }
          if (project === undefined && !cwd) throw new Error(`Name one of these projects: ${ids.join(', ')}.`);
          const entry = project === undefined ? { repo: cwd, withheld } : projects[project];
          result = { content: [{ type: 'text', text: await researchGit(entry.repo, args, entry.withheld, project === undefined ? commonDir : undefined) }] };
        } catch (error) {
          result = { isError: true, content: [{ type: 'text', text: error instanceof Error ? error.message : 'Git history could not be read.' }] };
        }
      }
      if (!result) throw new Error('Unsupported Git tool request.');
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\n');
    } catch {
      if (request?.id !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32602, message: 'Unsupported Git tool request.' } }) + '\n');
    }
  }
}
