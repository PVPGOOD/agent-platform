// Keep only recent successful reads, in memory and isolated by API client.
const scopes = new WeakMap<object, Map<string, unknown>>();
const capacity = 32;

export function readResourceCache<T>(scope: object, key: string): T | undefined {
  return scopes.get(scope)?.get(key) as T | undefined;
}

export function writeResourceCache<T>(scope: object, key: string, value: T): void {
  let entries = scopes.get(scope);
  if (!entries) {
    entries = new Map();
    scopes.set(scope, entries);
  }
  entries.delete(key);
  entries.set(key, value);
  if (entries.size > capacity) entries.delete(entries.keys().next().value!);
}

export function clearResourceCache(scope: object): void {
  scopes.delete(scope);
}
