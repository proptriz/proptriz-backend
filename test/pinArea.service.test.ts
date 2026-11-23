// Map-pin searches are saved as the area the pin falls in. The real `locate`
// runs here; only its edges (reverse geocode, NIPOST cache, config) are mocked.
jest.mock('../src/postcode/config', () => {
  const actual = jest.requireActual('../src/postcode/config');
  return { postcodeConfig: { ...actual.postcodeConfig, enabled: true } };
});
jest.mock('../src/postcode/country', () => ({
  reversePlace: jest.fn(),
  resolveCountry: jest.fn(),
  inNigeriaBBox: jest.fn(() => true),
  addressMatchesPlace: jest.fn(() => false),
}));
jest.mock('../src/postcode/cache', () => ({ cached: jest.fn() }));

import { reversePlace, resolveCountry } from '../src/postcode/country';
import { cached } from '../src/postcode/cache';
import { PinResolveError, resolvePinArea } from '../src/services/pinArea.service';
import { listingLocationKeys, searchLocationKey } from '../src/services/locationKeys';

const rev = reversePlace as jest.Mock;
const country = resolveCountry as jest.Mock;
const cache = cached as jest.Mock;

const LEKKI = { country_name: 'Nigeria', region: 'Lagos State', subregion: 'Eti-Osa', area: 'Lekki Phase 1' };
const nearbyHit = (code = 'LA-11-U34-ZR-63', distance = 20) =>
  async (opts: { kind: string }) => {
    if (opts.kind === 'nearby') return { value: { units: [{ postcode: code, distance_m: distance }] }, cached: false, stale: false };
    return { value: [], cached: true, stale: false }; // reference lists: names unknown, OSM names are used
  };

beforeEach(() => {
  jest.clearAllMocks();
  rev.mockResolvedValue(LEKKI);
  country.mockResolvedValue('NG');
  cache.mockImplementation(nearbyHit());
});

describe('resolvePinArea: Nigeria with a postcode', () => {
  it.each([
    ['area', 'LA-11-U34-ZR', 'Lekki Phase 1, Eti-Osa'],
    ['district', 'LA-11-U34', 'Lekki Phase 1, Eti-Osa'],
    ['subregion', 'LA-11', 'Eti-Osa, Lagos'],
    ['region', 'LA', 'Lagos'],
  ] as const)('snaps to the postcode prefix at tier %s', async (tier, prefix, label) => {
    const r = await resolvePinArea(6.45, 3.47, tier);
    expect(r).toEqual({ tier, location: { kind: 'postcode', postcode: prefix, label, tier } });
    expect(searchLocationKey(r.location)).toBe(`pc:${prefix}`);
  });

  it('defaults to the district', async () => {
    expect((await resolvePinArea(6.45, 3.47)).location.postcode).toBe('LA-11-U34');
  });

  it('never keeps the unit (the exact building)', async () => {
    const r = await resolvePinArea(6.45, 3.47, 'area');
    expect(r.location.postcode).not.toContain('63');
  });

  it('a new listing in that area matches the saved key', async () => {
    const { location } = await resolvePinArea(6.45, 3.47, 'district');
    const listing = {
      country: 'NG',
      postcode: { segments: { state: 'LA', lga: '11', district: 'U34', area: 'QX', unit: '01' } },
      place: { region: 'Lagos', subregion: 'Eti-Osa', area: 'Lekki' },
    };
    expect(listingLocationKeys(listing)).toContain(searchLocationKey(location));
  });
});

describe('resolvePinArea: place names', () => {
  it('uses place keys outside Nigeria', async () => {
    country.mockResolvedValue('KE');
    rev.mockResolvedValue({ country_name: 'Kenya', region: 'Nairobi', subregion: 'Westlands', area: 'Parklands' });
    const district = await resolvePinArea(-1.26, 36.81, 'district');
    expect(district.location).toEqual({
      kind: 'place', place: { country: 'KE', region: 'Nairobi', subregion: 'Westlands', area: 'Parklands' },
      label: 'Parklands, Westlands', tier: 'district',
    });
    expect(searchLocationKey(district.location)).toBe('pl:KE|nairobi|westlands|parklands');

    const sub = await resolvePinArea(-1.26, 36.81, 'subregion');
    expect(searchLocationKey(sub.location)).toBe('pl:KE|nairobi|westlands');
    const region = await resolvePinArea(-1.26, 36.81, 'region');
    expect(region.location).toMatchObject({ label: 'Nairobi, Kenya' });
    expect(searchLocationKey(region.location)).toBe('pl:KE|nairobi');
    // No NIPOST call for other countries.
    expect(cache).not.toHaveBeenCalled();
  });

  it('falls back to place names in Nigeria when NIPOST is down', async () => {
    cache.mockRejectedValue(new Error('NIPOST timeout'));
    const r = await resolvePinArea(6.45, 3.47, 'subregion');
    expect(r.location).toEqual({
      kind: 'place', place: { country: 'NG', region: 'Lagos', subregion: 'Eti-Osa', area: undefined },
      label: 'Eti-Osa, Lagos', tier: 'subregion',
    });
  });

  it('widens to the next level when the asked one is missing, and says so', async () => {
    country.mockResolvedValue('KE');
    rev.mockResolvedValue({ country_name: 'Kenya', region: 'Nairobi', subregion: 'Westlands' });
    const r = await resolvePinArea(-1.26, 36.81, 'area');
    expect(r.tier).toBe('subregion');
    expect(r.location.tier).toBe('subregion');
  });

  it('throws a 422 when nothing resolves (sea, no map data), without the coordinates in the message', async () => {
    country.mockResolvedValue(undefined);
    rev.mockResolvedValue(null);
    const err = await resolvePinArea(1.2345, 2.3456).catch((e) => e);
    expect(err).toBeInstanceOf(PinResolveError);
    expect(err.status).toBe(422);
    expect(err.message).not.toMatch(/1\.23|2\.34/);
  });

  it('throws a 422 when the reverse geocode itself fails', async () => {
    rev.mockRejectedValue(new Error('osm down'));
    await expect(resolvePinArea(6.45, 3.47)).rejects.toBeInstanceOf(PinResolveError);
  });
});

describe('two pins in one area', () => {
  it('give the same location (so the same fingerprint)', async () => {
    const a = await resolvePinArea(6.4501, 3.4701, 'district');
    cache.mockImplementation(nearbyHit('LA-11-U34-AB-07', 60));
    const b = await resolvePinArea(6.4512, 3.4688, 'district');
    expect(searchLocationKey(a.location)).toBe(searchLocationKey(b.location));
  });
});
