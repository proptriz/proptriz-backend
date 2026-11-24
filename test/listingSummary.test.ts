import { formatLocationText, formatPriceText, toListingSummary } from '../src/services/listingSummary';

describe('formatPriceText', () => {
  it('writes the amount with its currency, and the period for rentals only', () => {
    expect(formatPriceText({ price: 1_200_000, currency: 'NGN', listed_for: 'rent', period: 'yearly' })).toBe('₦1,200,000 /yr');
    expect(formatPriceText({ price: 85_000, currency: 'NGN', listed_for: 'rent', period: 'monthly' })).toBe('₦85,000 /mo');
    expect(formatPriceText({ price: 45_000_000, currency: 'NGN', listed_for: 'sale', period: null })).toBe('₦45,000,000');
    expect(formatPriceText({ price: 450, currency: 'USD', listed_for: 'sale' })).toBe('$450');
    expect(formatPriceText({ price: 20, currency: 'Pi', listed_for: 'sale' })).toBe('π 20');
  });
  it('defaults to naira when the listing has no currency', () => {
    expect(formatPriceText({ price: 5000, listed_for: 'sale' })).toBe('₦5,000');
  });
});

describe('formatLocationText', () => {
  it('prefers the neighbourhood and the area above it', () => {
    expect(formatLocationText({ place: { area: 'Lekki', subregion: 'Eti-Osa', region: 'Lagos' } })).toBe('Lekki, Eti-Osa');
    expect(formatLocationText({ place: { region: 'Lagos' } })).toBe('Lagos');
  });
  it('falls back to the typed address, shortened, or nothing', () => {
    expect(formatLocationText({ address: 'Admiralty Way, Lekki' })).toBe('Admiralty Way, Lekki');
    expect(formatLocationText({ address: 'x'.repeat(200) })?.length).toBe(80);
    expect(formatLocationText({})).toBeUndefined();
  });
});

describe('toListingSummary', () => {
  it('builds what an alert carries', () => {
    expect(toListingSummary({ _id: 'abc', title: 'Flat', price: 1000, listed_for: 'sale', banner: '', images: ['img.jpg'], address: 'Here' })).toEqual({
      id: 'abc', title: 'Flat', priceText: '₦1,000', locationText: 'Here', imageUrl: 'img.jpg',
    });
  });
});
