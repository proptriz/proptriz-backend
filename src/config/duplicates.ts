// src/config/duplicates.ts
// Thresholds for spotting duplicate listings, in one place. Duplicates are only
// ever flagged for review or shown as a warning; nothing is deleted or hidden
// automatically (agents legitimately list several units in one building).

export const DUPLICATE_RULES = {
  /** The same owner posting the same unit again. */
  sameOwner: {
    priceTolerance: 0.05,
    pinMeters: 50,
  },
  /** Two different owners posting the same property (copied or scam listings). */
  crossOwner: {
    pinMeters: 100,
    priceTolerance: 0.1,
    titleJaccard: 0.6,
    /** With a location match, this many of {price, title, category} must agree. */
    minExtraSignals: 2,
  },
  /** Photo perceptual hashes (64-bit): at most this many differing bits counts as the same photo. */
  phashMaxDistance: 8,
  /** Fingerprint: log-scale price buckets this wide, and the geohash precision (~38 m x 19 m cells). */
  fingerprintPriceStep: 0.05,
  geohashPrecision: 8,
  /** Nobody gets a second new-listing alert for a near-copy within this many days. */
  alertSkipDays: 14,
  /** Scan work per job run. */
  scanBatch: 40,
  geoCandidates: 50,
} as const;

/** Words ignored when comparing titles. */
export const TITLE_STOP_WORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'for', 'in', 'at', 'of', 'to', 'with', 'on', 'by', 'is', 'new',
  'rent', 'sale', 'let', 'lease', 'available', 'now', 'apartment', 'flat', 'house',
  'a', 'louer', 'vendre', 'de', 'la', 'le', 'les', 'du', 'des', 'et', 'pour',
  'ya', 'na', 'kwa', 'la', 'kupangisha', 'kuuza',
]);
