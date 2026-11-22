import { listingLocationKeys, searchFingerprint, searchLocationKey } from '../src/services/locationKeys';

describe('searchLocationKey', () => {
  it('uses the level the person chose for a postcode', () => {
    expect(searchLocationKey({ kind: 'postcode', postcode: 'la' })).toBe('pc:LA');
    expect(searchLocationKey({ kind: 'postcode', postcode: 'nonsense' })).toBeUndefined();
    expect(searchLocationKey({ kind: 'postcode', postcode: 'LA-11' })).toBe('pc:LA-11');
    expect(searchLocationKey({ kind: 'postcode', postcode: 'la 11 u34' })).toBe('pc:LA-11-U34');
  });

  it('ignores the unit of a full postcode: matching is by area', () => {
    expect(searchLocationKey({ kind: 'postcode', postcode: 'LA-11-U34-ZR-63' })).toBe('pc:LA-11-U34-ZR');
  });

  it('builds a place key, normalising case and spaces', () => {
    expect(searchLocationKey({ kind: 'place', place: { country: 'ke', region: ' Nairobi ' } })).toBe('pl:KE|nairobi');
    expect(
      searchLocationKey({ kind: 'place', place: { country: 'KE', region: 'Nairobi', subregion: 'Westlands', area: 'Parklands  North' } }),
    ).toBe('pl:KE|nairobi|westlands|parklands north');
  });

  it('does not accept a place with a gap in its levels', () => {
    // sub-region without a region is not a place; it falls back to the country level only
    expect(searchLocationKey({ kind: 'place', place: { country: 'KE', subregion: 'Westlands' } })).toBe('pl:KE');
  });

  it('means "anywhere" when there is no location', () => {
    expect(searchLocationKey(undefined)).toBeUndefined();
    expect(searchLocationKey(null)).toBeUndefined();
  });
});

describe('listingLocationKeys', () => {
  const lekki = {
    country: 'NG',
    postcode: { segments: { state: 'LA', lga: '11', district: 'U34', area: 'ZR', unit: '63' } },
    place: { region: 'Lagos', subregion: 'Eti-Osa', area: 'Lekki' },
  };

  it('lists every key that covers the listing, most specific first', () => {
    expect(listingLocationKeys(lekki)).toEqual([
      'pl:NG|lagos|eti-osa|lekki',
      'pl:NG|lagos|eti-osa',
      'pl:NG|lagos',
      'pc:LA-11-U34-ZR',
      'pc:LA-11-U34',
      'pc:LA-11',
      'pc:LA',
    ]);
  });

  it('a search made at any level finds the listing', () => {
    const keys = listingLocationKeys(lekki);
    for (const postcode of ['LA', 'LA-11', 'LA-11-U34', 'LA-11-U34-ZR-63']) {
      expect(keys).toContain(searchLocationKey({ kind: 'postcode', postcode })!);
    }
    expect(keys).toContain(searchLocationKey({ kind: 'place', place: { country: 'NG', region: 'LAGOS', subregion: 'eti-osa' } })!);
  });

  it('does not match a different area', () => {
    const keys = listingLocationKeys(lekki);
    expect(keys).not.toContain(searchLocationKey({ kind: 'postcode', postcode: 'LA-12' })!);
    expect(keys).not.toContain(searchLocationKey({ kind: 'postcode', postcode: 'AB' })!);
    expect(keys).not.toContain(searchLocationKey({ kind: 'place', place: { country: 'NG', region: 'Abuja' } })!);
  });

  it('uses postcode keys only for Nigerian listings, and handles a listing with no location', () => {
    expect(listingLocationKeys({ country: 'KE', postcode: { segments: { state: 'LA' } }, place: { region: 'Nairobi' } })).toEqual(['pl:KE|nairobi']);
    expect(listingLocationKeys({})).toEqual([]);
  });
});

describe('searchFingerprint', () => {
  const base = { listedFor: 'rent', category: 'house', minPrice: 1, maxPrice: 5, keywords: ['pool', 'gate'], locationKey: 'pc:LA' };
  it('is the same for the same criteria, whatever the keyword order', () => {
    expect(searchFingerprint(base)).toBe(searchFingerprint({ ...base, keywords: ['gate', 'pool'] }));
  });
  it('changes when any criterion changes', () => {
    expect(searchFingerprint(base)).not.toBe(searchFingerprint({ ...base, maxPrice: 6 }));
    expect(searchFingerprint(base)).not.toBe(searchFingerprint({ ...base, locationKey: undefined }));
    expect(searchFingerprint(base)).not.toBe(searchFingerprint({ ...base, listedFor: 'sale' }));
  });
});
