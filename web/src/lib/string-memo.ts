/**
 * Remember a pure function of a string. The transcript is rebuilt from the same cached messages on
 * every live event, so the same string instances come back each time and a hit costs one hash
 * lookup. The cache is dropped whole once it holds `max` entries, which bounds what it keeps of
 * sessions no longer open.
 */
export function memoByString<T>(fn: (input: string) => T, max = 4000): (input: string) => T {
  let cache = new Map<string, T>();
  return (input) => {
    const hit = cache.get(input);
    if (hit !== undefined) return hit;
    const value = fn(input);
    if (cache.size >= max) cache = new Map();
    cache.set(input, value);
    return value;
  };
}
