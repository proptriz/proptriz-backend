// src/services/ownerContact.service.ts
// A listing must give seekers a way to reach the owner: at least a phone
// number, a WhatsApp number or an email on the owner's profile (the details
// the listing page shows). Checked when a listing is created or relisted;
// the profile itself may still be saved with empty fields.
import UserSettings from '../models/userSettings';
import AppError from '../utils/errors';

export const CONTACT_REQUIRED = 'contact_required';

export class ContactRequiredError extends AppError {
  code = CONTACT_REQUIRED;
  constructor() {
    super('Add a phone number, WhatsApp number or email to your profile before listing a property', 422);
  }
}

export interface OwnerContact {
  phone: string;
  whatsapp: string;
  email: string;
}

const clean = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

/** The contact details a listing page shows for this owner (empty strings when unset). */
export async function ownerContact(userId: unknown): Promise<OwnerContact> {
  const s = await UserSettings.findOne({ user: userId }).select('phone whatsapp email').lean();
  return { phone: clean(s?.phone), whatsapp: clean(s?.whatsapp), email: clean(s?.email) };
}

export const hasContact = (c: OwnerContact) => !!(c.phone || c.whatsapp || c.email);

/** Throws ContactRequiredError (422) when the owner has no way to be reached. */
export async function assertCanList(userId: unknown): Promise<void> {
  if (!hasContact(await ownerContact(userId))) throw new ContactRequiredError();
}

/**
 * True when an update puts a listing back in front of seekers: it becomes
 * available, or its expiry moves later. The edit form sends the whole listing
 * back, so unchanged values are not a relist.
 */
export function isRelist(
  current: { status?: string | null; expired_by?: Date | string | null } | null | undefined,
  update: Record<string, unknown>,
): boolean {
  const becomesAvailable = update?.status === 'available' && current?.status !== 'available';
  const raw = update?.expired_by;
  const next = raw === undefined || raw === null || raw === '' ? NaN : new Date(raw as string).getTime();
  const prev = current?.expired_by ? new Date(current.expired_by).getTime() : 0;
  return becomesAvailable || (Number.isFinite(next) && next > prev);
}
