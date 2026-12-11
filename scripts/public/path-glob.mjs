/**
 * scripts/public/path-glob.mjs — the one translation from a path glob to a RegExp.
 *
 * ROLE
 * ----
 * Path globs name files by repository-relative POSIX path. Two tools must read the same glob the
 * same way or they stop agreeing about which files a decision covers: the export builder, which
 * uses them to withhold files from the published tree, and the shipping-reachability gate, which
 * must not demand that a withheld file be reachable. Keeping the translation here means a glob can
 * never be withheld by one and counted by the other.
 *
 * DEPENDENCIES: none. CALLERS: the export builder and `scripts/public/shipping-reachability-gate.mjs`.
 */

/**
 * Translate one glob into a RegExp over a POSIX-relative path.
 *
 * Multi-segment patterns must match the whole relative path. Matching only a path segment would
 * fail to apply nested exclusions.
 *
 * @param {string} glob A path glob.
 * @returns {RegExp} Anchored to the whole relative path. `**` spans any number of segments, `*`
 *          stays inside one segment.
 */
export function globToRegExp(glob) {
  let source = "";
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index];
    if (char === "*") {
      if (glob[index + 1] === "*") {
        // `**/` may span zero or more whole segments; a trailing `**` takes the rest of the path.
        if (glob[index + 2] === "/") { source += "(?:[^/]+/)*"; index += 2; }
        else { source += ".*"; index += 1; }
      } else {
        source += "[^/]*";
      }
    } else if (".+^${}()|[]\\?/".includes(char)) {
      source += `\\${char}`;
    } else {
      source += char;
    }
  }
  return new RegExp(`^${source}$`);
}
