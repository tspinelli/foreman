import { sep } from 'node:path';

export class WatchedReads<T> {
  #values = new Map<string, { promise: Promise<T>; result?: T }>();

  read(key: string, load: () => Promise<T>): Promise<T> {
    const cached = this.#values.get(key);
    if (cached) return cached.promise;
    const entry: { promise: Promise<T>; result?: T } = { promise: load().then(result => {
      entry.result = result;
      return result;
    }).catch(error => {
      if (this.#values.get(key) === entry) this.#values.delete(key);
      throw error;
    }) };
    this.#values.set(key, entry);
    return entry.promise;
  }

  peek(key: string): T | undefined { return this.#values.get(key)?.result; }

  delete(key: string): void { this.#values.delete(key); }

  invalidate(path: string): void {
    for (const key of this.#values.keys()) if (key === path || key.startsWith(path + sep)) this.#values.delete(key);
  }

  clear(): void { this.#values.clear(); }
}
