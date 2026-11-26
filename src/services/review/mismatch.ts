// src/services/review/mismatch.ts
// Does the address a lister typed name a different Nigerian state than the
// one their pin is in? Deliberately conservative: it only speaks up when the
// address names a recognised state (or its well-known cities) as a place, not
// as a street or a business, and never mentions the pin's own state. A flag
// is a review row only; nothing happens to the listing.
import { NG_STATE_NAMES, STREET_WORDS } from '../../config/reviewRules';

const norm = (s: string) => ` ${s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()} `;
const stripSuffix = (s: string) => s.replace(/\s+(state|lga)$/i, '').trim();

/** The state whose names include this one, if any (pin names like "Lagos State" or "FCT"). */
function stateOf(name?: string | null): string | null {
  if (!name) return null;
  const n = stripSuffix(name).toLowerCase();
  for (const [state, aliases] of Object.entries(NG_STATE_NAMES)) {
    if (state.toLowerCase() === n || aliases.some((a) => stripSuffix(a) === n)) return state;
  }
  if (/^(abuja|federal capital territory)$/i.test(n)) return 'Federal Capital Territory';
  return null;
}

const streetAfter = new RegExp(`^ (${STREET_WORDS.map((w) => w.replace(/ /g, '\\s')).join('|')}) `);

/** States the address names as a place (not "Lagos Street", "Kano Road", "Abuja Hotel"). */
export function statesNamed(address?: string | null): string[] {
  if (!address) return [];
  const hay = norm(address);
  const out = new Set<string>();
  for (const [state, aliases] of Object.entries(NG_STATE_NAMES)) {
    for (const alias of [state.toLowerCase(), ...aliases]) {
      const needle = ` ${alias} `;
      let i = hay.indexOf(needle);
      while (i !== -1) {
        const after = hay.slice(i + needle.length - 1);
        if (!streetAfter.test(after)) { out.add(state); break; }
        i = hay.indexOf(needle, i + 1);
      }
      if (out.has(state)) break;
    }
  }
  return [...out];
}

export interface MismatchResult {
  mismatch: boolean;
  /** The state the address names. */
  named?: string;
  /** The state the pin is in. */
  pinState?: string;
}

/**
 * True only when the address names exactly one recognised state, it is not
 * the pin's state, and the pin's state is known.
 */
export function addressMismatch(address: string | null | undefined, pinRegion: string | null | undefined): MismatchResult {
  const pinState = stateOf(pinRegion);
  if (!pinState) return { mismatch: false };
  const named = statesNamed(address);
  if (named.includes(pinState)) return { mismatch: false, pinState }; // also names the right state
  if (named.length !== 1) return { mismatch: false, pinState };      // none, or too many to be sure
  return { mismatch: true, named: named[0], pinState };
}
