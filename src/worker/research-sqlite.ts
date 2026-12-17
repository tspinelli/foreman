import { nodeExecutable, NodeRuntimeRemoved, removedNodeHelper } from '../core/node-runtime.ts';
import { execFile } from 'node:child_process';
import { lstat, open, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync, constants } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { blocked } from './research-files.ts';
import { within, type ReferenceTarget } from './references.ts';

const script = fileURLToPath(import.meta.url);
const exec = promisify(execFile);
const maxBytes = 100_000, maxRows = 200, maxValue = 1_000;
const truncated = '\n[Output shortened. Use a smaller selection to see more.]';
type Input = { path: string; sql: string };

function selectStatement(value: string) {
  if (typeof value !== 'string' || value.length > 32_000) throw new Error('Send a SELECT or WITH query of at most 32,000 characters.');
  const sql = value.trim().replace(/;$/, '');
  if (!/^(?:SELECT|WITH)\b/i.test(sql) || /[;\0]|\b(?:ATTACH|DETACH|PRAGMA|VACUUM|load_extension)\b/i.test(sql)) {
    throw new Error('Use one read-only SELECT or WITH query. For schema, use sqlite_schema or SELECT from pragma_table_info().');
  }
  return sql;
}

async function databasePath(root: string, targets: ReferenceTarget[], withheld: string[], path: string) {
  if (typeof path !== 'string' || !path || blocked(path) || path.includes('\0')) throw new Error('Choose a SQLite reference file from this project.');
  const requested = resolve(root, path);
  const contains = (entry: ReferenceTarget, base: string) => entry.folder ? within(base, requested) : base === requested;
  const entry = targets.find(entry => contains(entry, entry.target) || contains(entry, entry.link));
  if (!entry) throw new Error('That file is outside the listed reference paths.');
  const file = contains(entry, entry.target) ? requested : resolve(entry.target, relative(entry.link, requested));
  if (!within(root, file) || blocked(file) || withheld.some(name => within(resolve(root, name), file))
      || await realpath(file).catch(() => '') !== file || !(await lstat(file)).isFile()) {
    throw new Error('That path is not an available reference file.');
  }
  const handle = await open(file, 'r');
  try {
    const header = Buffer.alloc(16);
    await handle.read(header);
    if (header.toString() !== 'SQLite format 3\0') throw new Error('That reference file is not a SQLite database.');
  } finally { await handle.close(); }
  return file;
}

export async function researchSqlite(root: string, targets: ReferenceTarget[], withheld: string[], input: Input, timeoutMs = 10_000) {
  const sql = selectStatement(input?.sql);
  const file = await databasePath(root, targets, withheld, input?.path);
  const node = nodeExecutable();
  try {
    const result = await exec(node, [script, '--query', file, sql], {
      timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: maxBytes, env: {},
    });
    return result.stdout;
  } catch (error: any) {
    if (removedNodeHelper(node, error)) throw new NodeRuntimeRemoved();
    if (error.killed) throw new Error('The SQLite query timed out. Try a smaller selection.');
    throw new Error(error.stderr?.trim() || 'SQLite could not run this read-only query.');
  }
}

function query(file: string, input: string) {
  const sql = selectStatement(input);
  if (!isAbsolute(file) || blocked(file)) throw new Error('Choose an absolute path to a SQLite reference file.');
  const db = new DatabaseSync(pathToFileURL(file).href + '?mode=ro&immutable=1', { readOnly: true });
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF;');
    const readActions = new Set([constants.SQLITE_SELECT, constants.SQLITE_READ, constants.SQLITE_FUNCTION, constants.SQLITE_RECURSIVE]);
    const schemaPragmas = new Set(['table_info', 'table_xinfo', 'index_list', 'index_info', 'index_xinfo', 'foreign_key_list']);
    db.setAuthorizer((action, name) => readActions.has(action) || action === constants.SQLITE_PRAGMA && schemaPragmas.has(name ?? '') ? constants.SQLITE_OK : constants.SQLITE_DENY);
    const statement = db.prepare(sql);
    statement.setReturnArrays(true);
    statement.setReadBigInts(true);
    let output = '', bytes = 0, shortened = false, rows = 0;
    const append = (values: unknown[]) => {
      const line = values.map(value => {
        if (value instanceof Uint8Array) return `<blob ${value.byteLength} bytes>`;
        const text = String(value ?? 'NULL');
        if (text.length > maxValue) shortened = true;
        return text.slice(0, maxValue).replace(/[\t\r\n\0]/g, ' ');
      }).join('\t') + '\n';
      const size = Buffer.byteLength(line);
      if (bytes + size > maxBytes - Buffer.byteLength(truncated)) { shortened = true; return false; }
      bytes += size;
      output += line;
      return true;
    };
    if (append(statement.columns().map(column => column.name))) {
      for (const row of statement.iterate() as unknown as Iterable<unknown[]>) {
        if (rows++ === maxRows) { shortened = true; break; }
        if (!append(row)) break;
      }
    }
    return output + (shortened ? truncated : '');
  } finally { db.close(); }
}

if (process.argv[1] && resolve(process.argv[1]) === script) {
  if (process.argv[2] === '--query') {
    try { process.stdout.write(query(process.argv[3], process.argv[4])); }
    catch (error) { process.stderr.write((error as Error).message + '\n'); process.exitCode = 1; }
  } else {
    const [, , root, paths, privatePaths] = process.argv;
    const targets: ReferenceTarget[] = JSON.parse(paths), withheld: string[] = JSON.parse(privatePaths);
    const tools = [{
      name: 'query', description: 'Run one read-only SQLite SELECT against a listed reference file. Accepts relative and absolute paths.',
      inputSchema: { type: 'object', properties: { path: { type: 'string' }, sql: { type: 'string' } }, required: ['path', 'sql'], additionalProperties: false },
    }];
    for await (const line of createInterface({ input: process.stdin })) {
      let request: any;
      try {
        request = JSON.parse(line);
        if (request.id === undefined) continue;
        let result;
        if (request.method === 'initialize') result = { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'foreman-sqlite', version: '1' } };
        else if (request.method === 'ping') result = {};
        else if (request.method === 'tools/list') result = { tools };
        else if (request.method === 'tools/call' && request.params?.name === 'query') {
          const text = await researchSqlite(root, targets, withheld, request.params.arguments);
          result = { content: [{ type: 'text', text }] };
        } else throw new Error('Use the read-only SQLite query tool.');
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\n');
      } catch (error) {
        if (request?.id !== undefined) {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32602, message: (error as Error).message } }) + '\n');
        }
      }
    }
  }
}
