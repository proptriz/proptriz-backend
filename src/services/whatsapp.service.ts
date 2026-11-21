// src/services/whatsapp.service.ts
// Meta WhatsApp Cloud API: one approved template per listing alert.
//
// WhatsApp is paid per message, so it is OFF unless WHATSAPP_ENABLED=true and
// the credentials are set. It is not part of the first alerts release.
//
// Registered templates (WhatsApp Manager → Manage templates, category Utility).
// Only body parameters are sent. English wording below; fr/sw are in
// docs/alerts-setup.md.
//   new_listing_alert (en, fr, sw): {{1}} title, {{2}} price text, {{3}} location ("-" when absent), {{4}} listing URL
//     "Saved search alert: you asked Proptriz to notify you when a listing matches your saved search.
//      A listing was just published: {{1}}, {{2}}, {{3}}. Details: {{4}}
//      You can change or stop these alerts in your Proptriz notification settings."
//   listing_expiring (en, fr, sw): {{1}} title, {{2}} days left, {{3}} edit-listing URL
//     "Your Proptriz listing {{1}} expires in {{2}} day(s). Renew it here: {{3}} Thank you for using Proptriz."
//   listing_enquiry (en only, PARKED: do not send): {{1}} enquirer name, {{2}} title, {{3}} listing URL
//     "Hello, {{1}} is interested in your Proptriz listing {{2}}. Open the listing to see the details: {{3}}
//      Thank you for using Proptriz."

import axios from 'axios';
import logger from '../config/loggingConfig';
import { AlertLocale, ListingSummary, editListingUrl, listingUrl } from './notificationCopy';

const GRAPH_API_VERSION = 'v25.0';

const TEMPLATE_LANGUAGE: Record<AlertLocale, string> = { en: 'en', fr: 'fr', sw: 'sw' };

export function isWhatsappEnabled(): boolean {
  return (
    process.env.WHATSAPP_ENABLED === 'true' &&
    !!process.env.WHATSAPP_PHONE_NUMBER_ID &&
    !!process.env.WHATSAPP_ACCESS_TOKEN
  );
}

/** Last four digits only: phone numbers never go to the logs in full. */
function maskPhone(phone: string): string {
  return `…${phone.slice(-4)}`;
}

async function sendTemplate(
  to: string,
  templateName: string,
  bodyParams: string[],
  locale: AlertLocale = 'en',
): Promise<string> {
  if (!isWhatsappEnabled()) {
    throw new Error('WhatsApp is not enabled');
  }

  const url = `https://graph.facebook.com/${GRAPH_API_VERSION}/${process.env.WHATSAPP_PHONE_NUMBER_ID}/messages`;
  const recipient = to.replace(/^\+/, ''); // the Cloud API expects the number without "+"

  try {
    const res = await axios.post(url, {
      messaging_product: 'whatsapp',
      to: recipient,
      type: 'template',
      template: {
        name: templateName,
        language: { code: TEMPLATE_LANGUAGE[locale] },
        components: [{
          type: 'body',
          parameters: bodyParams.map((text) => ({ type: 'text', text })),
        }],
      },
    }, {
      headers: { Authorization: `Bearer ${process.env.WHATSAPP_ACCESS_TOKEN}`, 'Content-Type': 'application/json' },
      timeout: 10_000,
    });

    const messageId = res.data?.messages?.[0]?.id ?? 'unknown';
    logger.info(`[WhatsApp] Sent ${templateName} to ${maskPhone(recipient)}: ${messageId}`);
    return messageId;
  } catch (err: any) {
    // Log Meta's error body, but never the request (it carries the access token).
    logger.error(`[WhatsApp] ${templateName} to ${maskPhone(recipient)} failed`, {
      status: err.response?.status,
      error: err.response?.data?.error,
    });
    throw new Error(`Failed to send WhatsApp template (${templateName}): ${err.message}`);
  }
}

/** A new listing matches what the person is looking for. */
export async function whatsappNewListing(opts: {
  phone: string; listing: ListingSummary; locale?: AlertLocale;
}): Promise<void> {
  const { listing } = opts;
  await sendTemplate(
    opts.phone,
    'new_listing_alert',
    [listing.title, listing.priceText, listing.locationText ?? '-', listingUrl(listing.id)],
    opts.locale,
  );
}

/** Sent to the agent/owner when someone asks for the contact on their listing. */
export async function whatsappListingEnquiry(opts: {
  phone: string; listing: ListingSummary; enquirerName: string; locale?: AlertLocale;
}): Promise<void> {
  await sendTemplate(
    opts.phone,
    'listing_enquiry',
    [opts.enquirerName, opts.listing.title, listingUrl(opts.listing.id)],
    opts.locale,
  );
}

/** Sent to the agent/owner shortly before a listing expires. */
export async function whatsappListingExpiring(opts: {
  phone: string; listing: ListingSummary; daysLeft: number; locale?: AlertLocale;
}): Promise<void> {
  await sendTemplate(
    opts.phone,
    'listing_expiring',
    [opts.listing.title, String(opts.daysLeft), editListingUrl(opts.listing.id)],
    opts.locale,
  );
}
