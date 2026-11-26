// src/config/reviewRules.ts
// Rules for the admin review queue (WP8): price outliers and address mismatches.

export const OUTLIER_RULES = {
  /** Flag a price above this many times the median... */
  highMultiple: 5,
  /** ...or below this fraction of it. */
  lowFraction: 0.2,
  /** Comparable listings needed before a median is trusted; fewer falls back to the wider area. */
  minComparables: 8,
} as const;

/**
 * Nigerian states and the names people write for them. Only names that are
 * not common words or street names elsewhere; ambiguous ones (Niger, Delta,
 * Plateau, Benin) are left out on purpose, so the mismatch check stays quiet
 * unless it is sure.
 */
export const NG_STATE_NAMES: Record<string, string[]> = {
  Abia: ['abia', 'umuahia', 'aba'],
  Adamawa: ['adamawa', 'yola'],
  'Akwa Ibom': ['akwa ibom', 'uyo'],
  Anambra: ['anambra', 'awka', 'onitsha', 'nnewi'],
  Bauchi: ['bauchi'],
  Bayelsa: ['bayelsa', 'yenagoa'],
  Borno: ['borno', 'maiduguri'],
  'Cross River': ['cross river', 'calabar'],
  Ebonyi: ['ebonyi', 'abakaliki'],
  Edo: ['edo state', 'benin city'],
  Ekiti: ['ekiti', 'ado ekiti'],
  Enugu: ['enugu', 'nsukka'],
  'Federal Capital Territory': ['fct', 'abuja', 'garki', 'wuse', 'maitama', 'gwarinpa', 'kubwa', 'asokoro'],
  Gombe: ['gombe'],
  Imo: ['imo state', 'owerri'],
  Jigawa: ['jigawa', 'dutse'],
  Kaduna: ['kaduna', 'zaria'],
  Kano: ['kano'],
  Katsina: ['katsina'],
  Kebbi: ['kebbi', 'birnin kebbi'],
  Kogi: ['kogi', 'lokoja'],
  Kwara: ['kwara', 'ilorin'],
  Lagos: ['lagos', 'ikeja', 'lekki', 'ikoyi', 'victoria island', 'surulere', 'yaba', 'ajah', 'ikorodu', 'epe', 'badagry'],
  Nasarawa: ['nasarawa', 'lafia'],
  Ogun: ['ogun state', 'abeokuta', 'ijebu ode', 'sagamu', 'ota'],
  Ondo: ['ondo state', 'akure'],
  Osun: ['osun', 'osogbo', 'ile ife'],
  Oyo: ['oyo state', 'ibadan', 'ogbomosho'],
  Rivers: ['rivers state', 'port harcourt'],
  Sokoto: ['sokoto'],
  Taraba: ['taraba', 'jalingo'],
  Yobe: ['yobe', 'damaturu'],
  Zamfara: ['zamfara', 'gusau'],
};

/** A name followed by one of these is a street or a business, not the place ("Lagos Street", "Kano Road"). */
export const STREET_WORDS = [
  'street', 'st', 'road', 'rd', 'avenue', 'ave', 'close', 'crescent', 'cres', 'way', 'drive', 'dr', 'lane', 'ln',
  'junction', 'bus stop', 'expressway', 'express', 'garage', 'motor park', 'park', 'market', 'hotel', 'plaza',
  'estate', 'line', 'house', 'pharmacy', 'shop', 'stores', 'restaurant', 'bank', 'motors', 'transport',
];
