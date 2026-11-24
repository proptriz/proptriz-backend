// src/services/listingSummary.ts
// Builds the small, display-ready description of a listing that alerts carry.
import { ListingSummary } from './notificationCopy';

const CURRENCY_SYMBOL: Record<string, string> = {
  NGN: '₦',
  USD: '$',
  KES: 'KSh ',
  CFA: 'CFA ',
  CDF: 'FC ',
  Pi: 'π ',
};

const PERIOD_SUFFIX: Record<string, string> = {
  yearly: '/yr',
  monthly: '/mo',
  weekely: '/wk', // sic: the spelling stored by the listing form
  daily: '/day',
};

export interface ListingForSummary {
  _id: unknown;
  title: string;
  price: number;
  currency?: string | null;
  listed_for?: string | null;
  period?: string | null;
  banner?: string | null;
  images?: string[] | null;
  address?: string | null;
  place?: { area?: string | null; subregion?: string | null; region?: string | null } | null;
}

export function formatPriceText(listing: Pick<ListingForSummary, 'price' | 'currency' | 'listed_for' | 'period'>): string {
  const symbol = CURRENCY_SYMBOL[listing.currency ?? 'NGN'] ?? `${listing.currency} `;
  const amount = Number.isFinite(listing.price) ? Math.round(listing.price).toLocaleString('en-US') : '';
  const suffix = listing.listed_for === 'rent' && listing.period ? ` ${PERIOD_SUFFIX[listing.period] ?? ''}`.trimEnd() : '';
  return `${symbol}${amount}${suffix}`.trim();
}

/** "Tanke, Ilorin": the neighbourhood and the area above it, falling back to the typed address. */
export function formatLocationText(listing: Pick<ListingForSummary, 'address' | 'place'>): string | undefined {
  const place = listing.place;
  const named = [place?.area, place?.subregion ?? place?.region].filter((v): v is string => !!v && !!v.trim());
  if (named.length) return named.join(', ');
  const address = listing.address?.trim();
  return address ? address.slice(0, 80) : undefined;
}

export function toListingSummary(listing: ListingForSummary): ListingSummary {
  return {
    id: String(listing._id),
    title: listing.title,
    priceText: formatPriceText(listing),
    locationText: formatLocationText(listing),
    imageUrl: listing.banner || listing.images?.[0] || undefined,
  };
}
