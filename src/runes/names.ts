/**
 * Rune name and symbol rules, exactly as the rune launcher checks them (RuneNames in the
 * contracts), so a name or symbol that passes here is not refused on chain for its form.
 *
 * A name is 1 to 26 capital letters A to Z, with single spacers "•" (U+2022) allowed between two
 * letters, as in OKEAN•PERPS. Two names are the same rune when their letters match, spacers
 * ignored. A symbol is 1 to 6 characters of well-formed text with no control characters.
 */

/** The mark between words of a rune's name, as in OKEAN•PERPS. */
export const RUNE_SPACER = "•";
/** Most letters a rune's name may have; spacers do not count. */
export const RUNE_MAX_LETTERS = 26;
/** Most characters a rune's symbol may have. */
export const RUNE_SYMBOL_MAX_CHARS = 6;

/** Why a name is refused, or null when it is a rune name. */
export type RuneNameProblem = "empty" | "letters" | "spacers" | "length";

/** What is wrong with `name` as a rune name, by the launcher's rules; null when nothing is. */
export function runeNameProblem(name: string): RuneNameProblem | null {
  if (name.length === 0) return "empty";
  let letters = 0;
  for (let i = 0; i < name.length; i++) {
    const c = name.charAt(i);
    if (c >= "A" && c <= "Z") {
      letters++;
      continue;
    }
    if (c !== RUNE_SPACER) return "letters";
    // A spacer: after a letter, and followed by one.
    const before = name[i - 1];
    const after = name[i + 1];
    if (!isLetter(before) || !isLetter(after)) return "spacers";
  }
  if (letters === 0) return "letters";
  if (letters > RUNE_MAX_LETTERS) return "length";
  return null;
}

/** Whether the launcher takes `name` as a rune name. */
export function isRuneName(name: string): boolean {
  return runeNameProblem(name) === null;
}

/**
 * The name's letters, spacers removed: two names with the same letters are the same rune, and
 * the launcher refuses the second. Throws for a name that is not a rune name.
 */
export function runeNameKey(name: string): string {
  const problem = runeNameProblem(name);
  if (problem !== null) throw new RangeError(`"${name}" is not a rune name (${problem}).`);
  return name.replaceAll(RUNE_SPACER, "");
}

/**
 * A typed name as the launcher would read it: capitals, with a typed point or middle dot as a
 * spacer. Whether the result is a rune name is for isRuneName to say.
 */
export function normalizeRuneName(input: string): string {
  return input.trim().toUpperCase().replace(/[.·]/g, RUNE_SPACER);
}

/** Whether the launcher takes `symbol`: 1 to 6 characters, well formed, no control characters. */
export function isRuneSymbol(symbol: string): boolean {
  if (!wellFormed(symbol)) return false;
  const chars = [...symbol];
  if (chars.length === 0 || chars.length > RUNE_SYMBOL_MAX_CHARS) return false;
  return chars.every((ch) => {
    const code = ch.codePointAt(0) ?? 0;
    // C0 controls, delete and C1 controls.
    return !(code < 0x20 || (code >= 0x7f && code <= 0x9f));
  });
}

/** Whether `text` has no lone surrogate, so it encodes as well-formed UTF-8. */
function wellFormed(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (unit >= 0xdc00 && unit <= 0xdfff) return false;
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      i++;
    }
  }
  return true;
}

function isLetter(c: string | undefined): boolean {
  return c !== undefined && c >= "A" && c <= "Z";
}
