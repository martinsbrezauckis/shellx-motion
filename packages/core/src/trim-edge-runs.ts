/**
 * Remove every leading and trailing occurrence of one character from `value`, in linear time.
 *
 * This is the drop-in replacement for the identifier-slug idiom
 * `value.replace(/^_+|_+$/g, "")` (and its `-` twin). That regex is polynomial: the `_+$` branch
 * is retried at every start index inside a run, and when the run is interior (not at the start of
 * the string) and followed by another character, each retry scans the rest of the run before
 * failing at `$`. A run of `n` characters therefore costs O(n^2): `"x" + "_".repeat(80_000) + "x"`
 * takes over a second in V8 (a CodeQL `js/polynomial-redos` finding). Slug inputs are
 * caller-controlled ids and names, so the cost is reachable. Two index scans from the edges are
 * O(n) and visit each code unit at most once.
 *
 * Behaviour is identical to the regex for every input: only a run touching the start or the end
 * of the string is removed, interior runs are kept, a string made entirely of `char` becomes the
 * empty string, and matching is per UTF-16 code unit exactly like a non-`u` regex (so `char`
 * must be a single code unit, which is checked rather than silently mis-trimmed).
 *
 * @param value Text to trim.
 * @param char Exactly one UTF-16 code unit, for example `"_"` or `"-"`.
 * @throws {RangeError} When `char` is not exactly one UTF-16 code unit.
 */
export function trimEdgeRuns(value: string, char: string): string {
  if (char.length !== 1) throw new RangeError("trimEdgeRuns requires exactly one UTF-16 code unit to trim.");
  let start = 0;
  let end = value.length;
  while (start < end && value[start] === char) start += 1;
  while (end > start && value[end - 1] === char) end -= 1;
  return start === 0 && end === value.length ? value : value.slice(start, end);
}

/**
 * Remove the run of trailing characters drawn from `chars`, in linear time.
 *
 * Drop-in replacement for `value.replace(/[chars]+$/, "")` — for example `/\/+$/` (one character)
 * or `/[\\/]+$/` (a small set). Those regexes are polynomial for the same reason `^_+|_+$` was: with
 * no start anchor the engine retries `[chars]+$` from every index inside an interior run, and each
 * retry rescans the rest of the run before failing at the character that ends it. A run of `n`
 * characters followed by one other character costs O(n^2) (`"/".repeat(200_000) + "x"` takes seconds),
 * and the inputs are caller-controlled paths and URLs. One scan from the end is O(n).
 *
 * Behaviour is identical to the regex for every input: only the maximal run touching the end of the
 * string is removed, interior runs stay, a string made entirely of `chars` becomes the empty string,
 * and matching is per UTF-16 code unit exactly like a non-`u` regex character class. `chars` is the
 * set of code units to trim, in any order and with repeats allowed; it is deliberately not a pattern,
 * so `\s`-style classes are spelled out by the caller instead of being approximated here.
 *
 * @param value Text to trim.
 * @param chars The UTF-16 code units that make up a trimmable run, for example `"/"` or `"\\/"`.
 * @throws {RangeError} When `chars` is empty (a trim that can never trim is a caller bug).
 */
export function trimTrailingRuns(value: string, chars: string): string {
  if (chars.length === 0) throw new RangeError("trimTrailingRuns requires at least one UTF-16 code unit to trim.");
  let end = value.length;
  while (end > 0 && chars.includes(value[end - 1]!)) end -= 1;
  return end === value.length ? value : value.slice(0, end);
}
