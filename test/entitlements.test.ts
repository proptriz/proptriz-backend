import { entitlements } from '../src/services/entitlements';
import { PLAN_TABLE } from '../src/config/plans';

describe('entitlements', () => {
  it('gives everyone 3 saved searches on the free plan', () => {
    expect(entitlements({ plan: 'free' }).savedSearches).toBe(3);
    expect(entitlements(undefined).savedSearches).toBe(3);
    expect(entitlements(null).savedSearches).toBe(3);
    expect(entitlements({}).savedSearches).toBe(3);
  });

  it('falls back to free for an unknown plan instead of failing', () => {
    expect(entitlements({ plan: 'platinum' })).toEqual(PLAN_TABLE.free);
    expect(entitlements({ plan: '__proto__' })).toEqual(PLAN_TABLE.free);
  });

  it("keeps today's behaviour for the placeholder limits", () => {
    expect(entitlements()).toEqual({
      savedSearches: 3, activeListings: null, featuredSlots: 0,
      adminSend: { perMessage: 500, perDay: 2000, confirmAbove: 50 },
      listingsPerDay: 10,
      postcodeRechecksPerDay: 200,
    });
  });

  it('returns a copy, so a caller cannot change the plan table', () => {
    entitlements().savedSearches = 99;
    expect(PLAN_TABLE.free.savedSearches).toBe(3);
  });
});
