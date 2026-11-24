// WP5: geography filters for the admin dashboard. Models are in memory
// (test/helpers/memoryModel.ts): filters run through sift and the option
// pipelines are evaluated stage by stage.
import { memoryModel } from './helpers/memoryModel';

const listings: Record<string, any>[] = [];
const people: Record<string, any>[] = [];
const contacts: Record<string, any>[] = [];
const reviews: Record<string, any>[] = [];

jest.mock('../src/models/property', () => ({ __esModule: true, default: memoryModel(listings) }));
jest.mock('../src/models/user', () => ({ __esModule: true, default: memoryModel(people) }));
jest.mock('../src/models/propertyContact', () => ({ __esModule: true, default: memoryModel(contacts) }));
jest.mock('../src/models/propertyReview', () => ({ __esModule: true, default: memoryModel(reviews) }));
jest.mock('../src/models/landmark', () => ({ __esModule: true, default: memoryModel([]) }));
jest.mock('../src/models/authIdentity', () => ({ __esModule: true, default: memoryModel([]) }));
jest.mock('../src/models/userSettings', () => ({ __esModule: true, default: memoryModel([]) }));
jest.mock('../src/models/notification', () => ({ Notification: memoryModel([]) }));
jest.mock('../src/models/deviceToken', () => ({ DeviceToken: memoryModel([]), LIVE_DEVICE_DAYS: 60, pruneStaleTokens: jest.fn() }));
jest.mock('../src/models/adminAction', () => ({ AdminAction: { create: jest.fn() } }));
jest.mock('../src/models/propertyReplyReview', () => ({ __esModule: true, default: memoryModel([]) }));
jest.mock('../src/models/notificationSettings', () => ({ NotificationSettings: memoryModel([]) }));
jest.mock('../src/postcode/models', () => ({ PostcodeUsage: memoryModel([]) }));
jest.mock('../src/services/jobs.service', () => ({ getJobStatus: jest.fn(), getLastTickAt: jest.fn(), TICK_STALE_MS: 1 }));

import Property from '../src/models/property';
import { clearGeoCache, geoMatch, geoOptions, nameRegex, parseGeo } from '../src/services/admin/geo.service';
import { getBreakdowns, getOverview, getTimeseries } from '../src/services/admin/adminStats.service';
import { matches } from './helpers/memoryModel';
import { listProperties, listUsers } from '../src/services/admin/admin.service';

const NOW = new Date('2026-11-22T12:00:00Z');
const day = (n: number) => new Date(NOW.getTime() - n * 86_400_000);
let seq = 0;
const add = (over: Record<string, any>) => {
  const row = { _id: `p${++seq}`, status: 'available', category: 'house', listed_for: 'rent', currency: 'NGN', createdAt: day(1), expired_by: day(-30), ...over };
  listings.push(row);
  return row;
};
const ng = (user: string, area: string, seg?: { state: string; lga: string; district: string }, over: Record<string, any> = {}) =>
  add({ user, country: 'NG', place: { country_name: 'Nigeria', region: 'Lagos', subregion: 'Eti-Osa', area }, ...(seg ? { postcode: { segments: seg } } : {}), ...over });

beforeEach(() => {
  [listings, people, contacts, reviews].forEach((a) => (a.length = 0));
  seq = 0;
  clearGeoCache();
  (Property.aggregate as jest.Mock).mockClear();

  people.push({ _id: 'u1', createdAt: day(2) }, { _id: 'u2', createdAt: day(40) }, { _id: 'u3', createdAt: day(3) });
  ng('u1', 'Lekki Phase 1', { state: 'LA', lga: '11', district: 'U34' });
  ng('u1', 'Lekki', { state: 'LA', lga: '11', district: 'U34' });
  ng('u2', 'Ajah', { state: 'LA', lga: '11', district: 'U40' }, { createdAt: day(20) });
  ng('u2', ' lekki  phase 1 ');               // no postcode: counted by area name
  add({ user: 'u2', country: 'NG', place: { country_name: 'Nigeria', region: 'lagos ', subregion: 'Ikeja', area: 'Alausa' } });
  add({ user: 'u3', country: 'NG', place: { country_name: 'Nigeria', region: 'Oyo', subregion: 'Ibadan North', area: 'Bodija' } });
  add({ user: 'u3', country: 'KE', place: { country_name: 'Kenya', region: 'Nairobi', subregion: 'Westlands', area: 'Parklands' } });
  contacts.push({ property: 'p1', channel: 'whatsapp', createdAt: day(1) }, { property: 'p6', channel: 'call', createdAt: day(1) });
});

describe('parseGeo', () => {
  it('reads contiguous levels only, and validates the country', () => {
    expect(parseGeo({})).toBeNull();
    expect(parseGeo({ country: 'Nigeria' })).toBeNull();
    expect(parseGeo({ country: 'ng', region: ' Lagos ' })).toEqual({ country: 'NG', region: 'Lagos' });
    expect(parseGeo({ country: 'NG', subregion: 'Eti-Osa', area: 'pc:LA-11-U34' })).toEqual({ country: 'NG' });
    expect(parseGeo({ country: 'NG', region: 'Lagos', subregion: 'Eti-Osa', area: 'pc:LA-11-U34' }))
      .toEqual({ country: 'NG', region: 'Lagos', subregion: 'Eti-Osa', area: 'pc:LA-11-U34' });
    expect(parseGeo({ country: ['NG'] as any })).toBeNull();
  });
});

describe('geoMatch', () => {
  const ids = (geo: any) => listings.filter(matches(geoMatch(geo))).map((l) => l._id);

  it('compares names the way saved-search keys do (case and spaces)', () => {
    expect(nameRegex('lekki  phase 1').test(' Lekki Phase 1 ')).toBe(true);
    expect(nameRegex('Lekki').test('Lekki Phase 1')).toBe(false);
    expect(nameRegex('a.b').test('axb')).toBe(false);
    expect(ids({ country: 'NG', region: 'lagos' })).toEqual(['p1', 'p2', 'p3', 'p4', 'p5']);
  });

  it('matches a Nigerian postcode district by its segments', () => {
    expect(ids({ country: 'NG', region: 'Lagos', subregion: 'Eti-Osa', area: 'pc:LA-11-U34' })).toEqual(['p1', 'p2']);
  });

  it('matches an area by name for listings without a postcode', () => {
    expect(ids({ country: 'NG', region: 'Lagos', subregion: 'Eti-Osa', area: 'pl:lekki phase 1' })).toEqual(['p1', 'p4']);
  });

  it('is empty without a geography', () => {
    expect(geoMatch(null)).toEqual({});
  });
});

describe('geoOptions', () => {
  it('lists countries with counts, most listings first', async () => {
    const r = await geoOptions({}, 0);
    expect(r.level).toBe('country');
    expect(r.options).toEqual([
      { value: 'NG', label: 'Nigeria', count: 6 },
      { value: 'KE', label: 'Kenya', count: 1 },
    ]);
  });

  it('merges spellings of one region and labels it with the usual one', async () => {
    const r = await geoOptions({ country: 'NG' }, 0);
    expect(r.level).toBe('region');
    expect(r.options).toEqual([
      { value: 'lagos', label: 'Lagos', count: 5 },
      { value: 'oyo', label: 'Oyo', count: 1 },
    ]);
  });

  it('lists subregions inside a region', async () => {
    const r = await geoOptions({ country: 'NG', region: 'lagos' }, 0);
    expect(r).toMatchObject({ level: 'subregion', parent: { country: 'NG', region: 'lagos' } });
    expect(r.options).toEqual([
      { value: 'eti-osa', label: 'Eti-Osa', count: 4 },
      { value: 'ikeja', label: 'Ikeja', count: 1 },
    ]);
  });

  it('one "District / area" level: postcode districts in Nigeria, area names for the rest', async () => {
    const r = await geoOptions({ country: 'NG', region: 'Lagos', subregion: 'Eti-Osa' }, 0);
    expect(r.level).toBe('area');
    expect(r.options).toEqual([
      { value: 'pc:LA-11-U34', label: expect.stringMatching(/^U34 · Lekki/), count: 2 },
      { value: 'pc:LA-11-U40', label: 'U40 · Ajah', count: 1 },
      { value: 'pl:lekki phase 1', label: 'lekki phase 1', count: 1 },
    ]);
  });

  it('uses area names outside Nigeria', async () => {
    const r = await geoOptions({ country: 'KE', region: 'Nairobi', subregion: 'Westlands' }, 0);
    expect(r.options).toEqual([{ value: 'pl:parklands', label: 'Parklands', count: 1 }]);
  });

  it('caches for a few minutes', async () => {
    await geoOptions({ country: 'NG' }, 0);
    const calls = (Property.aggregate as jest.Mock).mock.calls.length;
    await geoOptions({ country: 'ng' }, 60_000);
    expect((Property.aggregate as jest.Mock).mock.calls.length).toBe(calls);
    await geoOptions({ country: 'NG' }, 6 * 60_000);
    expect((Property.aggregate as jest.Mock).mock.calls.length).toBeGreaterThan(calls);
  });
});

describe('filtered counts', () => {
  it('overview: listings in the area, contacts on them, and the people who list there', async () => {
    const all = await getOverview(NOW);
    expect(all.properties.total).toBe(7);
    expect(all.users.total).toBe(3);
    expect(all.contacts.total).toBe(2);
    expect(all.geo).toBeNull();

    const etiOsa = await getOverview(NOW, { country: 'NG', region: 'Lagos', subregion: 'Eti-Osa' });
    expect(etiOsa.geo).toEqual({ country: 'NG', region: 'Lagos', subregion: 'Eti-Osa' });
    expect(etiOsa.properties).toMatchObject({ total: 4, new7d: 3, available: 4 });
    expect(etiOsa.users).toMatchObject({ total: 2, new7d: 1 });
    expect(etiOsa.contacts).toMatchObject({ total: 1, byChannel: { whatsapp: 1 } });

    const district = await getOverview(NOW, { country: 'NG', region: 'Lagos', subregion: 'Eti-Osa', area: 'pc:LA-11-U34' });
    expect(district.properties.total).toBe(2);
    expect(district.users.total).toBe(1);
  });

  it('time series: properties and contacts follow the area; other metrics say they do not', async () => {
    const geo = { country: 'NG', region: 'Lagos', subregion: 'Eti-Osa' };
    const props = await getTimeseries('properties', 30, NOW, geo);
    expect(props).toMatchObject({ geoApplied: true, total: 4 });
    const leads = await getTimeseries('contacts', 30, NOW, geo);
    expect(leads).toMatchObject({ geoApplied: true, total: 1 });
    const users = await getTimeseries('users', 30, NOW, geo);
    expect(users.geoApplied).toBe(false);
  });

  it('breakdowns: listing breakdowns within the area', async () => {
    const r = await getBreakdowns({ country: 'KE' });
    expect(r.properties.country).toEqual({ KE: 1 });
    expect(r.properties.topRegions).toEqual([{ region: 'Nairobi', count: 1 }]);
  });
});

describe('admin lists', () => {
  it('properties: the same filter, from the query string', async () => {
    const r = await listProperties({ country: 'NG', region: 'Lagos', subregion: 'Eti-Osa', area: 'pc:LA-11-U40' });
    expect(r.total).toBe(1);
    const all = await listProperties({ country: 'ng' });
    expect(all.total).toBe(6);
  });

  it('users: people with a listing in the area', async () => {
    const r = await listUsers({ country: 'NG', region: 'Oyo' });
    expect(r.total).toBe(1);
    const ke = await listUsers({ country: 'KE' });
    expect(ke.total).toBe(1);
    const none = await listUsers({ country: 'GH' });
    expect(none.total).toBe(0);
  });
});
