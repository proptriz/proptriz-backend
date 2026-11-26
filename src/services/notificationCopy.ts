// src/services/notificationCopy.ts
// Wording for every alert, in the three languages the app ships in.
// One source for email, push and WhatsApp so the channels never drift apart.

export type AlertLocale = 'en' | 'fr' | 'sw';

export const DEFAULT_ALERT_LOCALE: AlertLocale = 'en';

export function toAlertLocale(value?: string | null): AlertLocale {
  return value === 'fr' || value === 'sw' || value === 'en' ? value : DEFAULT_ALERT_LOCALE;
}

/** The listing details an alert needs. Kept small and platform-neutral. */
export interface ListingSummary {
  id: string;
  title: string;
  /** Already formatted for display, e.g. "₦1,200,000 / year" */
  priceText: string;
  /** e.g. "Tanke, Ilorin" */
  locationText?: string;
  imageUrl?: string;
}

interface AlertCopy {
  greeting: (name: string) => string;
  viewListing: string;
  manageAlerts: string;
  footer: string;
  linkFallback: string;

  newListing: {
    subject: (l: ListingSummary) => string;
    heading: string;
    intro: (searchName?: string) => string;
    pushTitle: string;
    pushBody: (l: ListingSummary) => string;
  };
  enquiry: {
    subject: (l: ListingSummary) => string;
    heading: string;
    intro: (enquirer: string, l: ListingSummary) => string;
    pushTitle: string;
    pushBody: (enquirer: string, l: ListingSummary) => string;
  };
  expiring: {
    subject: (l: ListingSummary, days: number) => string;
    heading: string;
    intro: (l: ListingSummary, days: number) => string;
    cta: string;
    pushTitle: string;
    pushBody: (l: ListingSummary, days: number) => string;
  };
  welcome: {
    subject: string;
    heading: string;
    intro: string;
    cta: string;
  };
  /** The listing has passed its expiry date and no longer shows in search. */
  expired: {
    pushTitle: string;
    pushBody: (l: ListingSummary) => string;
  };
  /** Notices about an admin decision. Always sent (type "system"). */
  moderation: {
    statusName: Record<'available' | 'sold' | 'rented' | 'unavailable' | 'expired', string>;
    hiddenTitle: string;
    hiddenBody: (title: string, reason?: string) => string;
    restoredTitle: string;
    restoredBody: (title: string) => string;
    statusTitle: string;
    statusBody: (title: string, status: string) => string;
    deletedTitle: string;
    deletedBody: (title: string, reason?: string) => string;
    suspendedTitle: string;
    suspendedBody: (reason: string, contact?: string) => string;
    reinstatedTitle: string;
    reinstatedBody: (restored: number) => string;
  };
  digest: {
    subject: (count: number) => string;
    heading: string;
    intro: (count: number) => string;
    more: (count: number) => string;
    open: string;
    openInbox: string;
  };
  test: {
    title: string;
    body: string;
  };
}

const where = (l: ListingSummary) => (l.locationText ? ` · ${l.locationText}` : '');

const en: AlertCopy = {
  greeting: (name) => `Hi ${name},`,
  viewListing: 'View listing',
  manageAlerts: 'Manage alerts',
  footer: 'You are receiving this because alerts are turned on for your Proptriz account.',
  linkFallback: 'If the button does not work, open this link:',

  newListing: {
    subject: (l) => `New listing: ${l.title}`,
    heading: 'A new listing matches your search',
    intro: (searchName) =>
      searchName
        ? `A property that matches your saved search "${searchName}" was just listed.`
        : 'A property that matches what you are looking for was just listed.',
    pushTitle: 'New listing for you',
    pushBody: (l) => `${l.title} · ${l.priceText}${where(l)}`,
  },
  enquiry: {
    subject: (l) => `New enquiry on ${l.title}`,
    heading: 'Someone is interested in your listing',
    intro: (enquirer, l) => `${enquirer} asked for your contact details on "${l.title}".`,
    pushTitle: 'New enquiry',
    pushBody: (enquirer, l) => `${enquirer} is interested in ${l.title}`,
  },
  expiring: {
    subject: (l, days) =>
      days <= 1 ? `Your listing expires tomorrow: ${l.title}` : `Your listing expires in ${days} days: ${l.title}`,
    heading: 'Your listing is about to expire',
    intro: (l, days) =>
      days <= 1
        ? `"${l.title}" will stop showing in search tomorrow. Renew it to keep it visible.`
        : `"${l.title}" will stop showing in search in ${days} days. Renew it to keep it visible.`,
    cta: 'Renew listing',
    pushTitle: 'Listing expiring soon',
    pushBody: (l, days) =>
      days <= 1 ? `${l.title} expires tomorrow. Renew it to stay visible.` : `${l.title} expires in ${days} days. Renew it to stay visible.`,
  },
  welcome: {
    subject: 'Welcome to Proptriz',
    heading: 'Welcome to Proptriz',
    intro: 'Your account is ready. Search homes to rent or buy, save a search, and we will alert you when a matching property is listed.',
    cta: 'Start exploring',
  },
  expired: {
    pushTitle: 'Your listing has expired',
    pushBody: (l) => `${l.title} no longer shows in search. Renew or edit it to list it again.`,
  },
  moderation: {
    statusName: { available: 'available', sold: 'sold', rented: 'rented', unavailable: 'unavailable', expired: 'expired' },
    hiddenTitle: 'Your listing was hidden',
    hiddenBody: (title, reason) => `Our team hid "${title}" from search.${reason ? ` Reason: ${reason}` : ''} Edit it or contact support if you think this is a mistake.`,
    restoredTitle: 'Your listing is visible again',
    restoredBody: (title) => `Our team made "${title}" visible in search again.`,
    statusTitle: 'Your listing was updated',
    statusBody: (title, status) => `Our team marked "${title}" as ${status}.`,
    deletedTitle: 'Your listing was removed',
    deletedBody: (title, reason) => `Our team removed "${title}".${reason ? ` Reason: ${reason}` : ''}`,
    suspendedTitle: 'Your account has been suspended',
    suspendedBody: (reason, contact) =>
      `Your Proptriz account was suspended. Reason: ${reason}${contact ? ` To appeal, email ${contact}.` : ''}`,
    reinstatedTitle: 'Your account is active again',
    reinstatedBody: (restored) =>
      restored === 1
        ? 'Your Proptriz account was reinstated and 1 listing is visible again.'
        : restored > 1
          ? `Your Proptriz account was reinstated and ${restored} listings are visible again.`
          : 'Your Proptriz account was reinstated. You can sign in again.',
  },
  digest: {
    subject: (count) => (count === 1 ? '1 new alert on Proptriz' : `${count} new alerts on Proptriz`),
    heading: 'Your Proptriz alerts',
    intro: (count) => (count === 1 ? 'You have 1 alert you have not opened yet.' : `You have ${count} alerts you have not opened yet.`),
    more: (count) => (count === 1 ? 'and 1 more in your inbox' : `and ${count} more in your inbox`),
    open: 'Open',
    openInbox: 'Open my inbox',
  },
  test: {
    title: 'Proptriz test alert',
    body: 'Alerts are working. This is how new listings will reach you.',
  },
};

const fr: AlertCopy = {
  greeting: (name) => `Bonjour ${name},`,
  viewListing: "Voir l'annonce",
  manageAlerts: 'Gérer les alertes',
  footer: 'Vous recevez ce message parce que les alertes sont activées sur votre compte Proptriz.',
  linkFallback: 'Si le bouton ne fonctionne pas, ouvrez ce lien :',

  newListing: {
    subject: (l) => `Nouvelle annonce : ${l.title}`,
    heading: 'Une nouvelle annonce correspond à votre recherche',
    intro: (searchName) =>
      searchName
        ? `Un bien correspondant à votre recherche enregistrée « ${searchName} » vient d'être publié.`
        : "Un bien correspondant à ce que vous recherchez vient d'être publié.",
    pushTitle: 'Nouvelle annonce pour vous',
    pushBody: (l) => `${l.title} · ${l.priceText}${where(l)}`,
  },
  enquiry: {
    subject: (l) => `Nouvelle demande pour ${l.title}`,
    heading: "Quelqu'un s'intéresse à votre annonce",
    intro: (enquirer, l) => `${enquirer} a demandé vos coordonnées pour « ${l.title} ».`,
    pushTitle: 'Nouvelle demande',
    pushBody: (enquirer, l) => `${enquirer} s'intéresse à ${l.title}`,
  },
  expiring: {
    subject: (l, days) =>
      days <= 1 ? `Votre annonce expire demain : ${l.title}` : `Votre annonce expire dans ${days} jours : ${l.title}`,
    heading: 'Votre annonce expire bientôt',
    intro: (l, days) =>
      days <= 1
        ? `« ${l.title} » ne sera plus visible dans les recherches dès demain. Renouvelez-la pour qu'elle reste visible.`
        : `« ${l.title} » ne sera plus visible dans les recherches dans ${days} jours. Renouvelez-la pour qu'elle reste visible.`,
    cta: "Renouveler l'annonce",
    pushTitle: 'Annonce bientôt expirée',
    pushBody: (l, days) =>
      days <= 1 ? `${l.title} expire demain. Renouvelez-la pour rester visible.` : `${l.title} expire dans ${days} jours. Renouvelez-la pour rester visible.`,
  },
  welcome: {
    subject: 'Bienvenue sur Proptriz',
    heading: 'Bienvenue sur Proptriz',
    intro: "Votre compte est prêt. Cherchez un logement à louer ou à acheter, enregistrez une recherche, et nous vous préviendrons dès qu'un bien correspondant sera publié.",
    cta: 'Commencer à explorer',
  },
  expired: {
    pushTitle: 'Votre annonce a expiré',
    pushBody: (l) => `${l.title} n'apparaît plus dans les recherches. Renouvelez-la ou modifiez-la pour la republier.`,
  },
  moderation: {
    statusName: { available: 'disponible', sold: 'vendue', rented: 'louée', unavailable: 'indisponible', expired: 'expirée' },
    hiddenTitle: 'Votre annonce a été masquée',
    hiddenBody: (title, reason) => `Notre équipe a masqué « ${title} » des recherches.${reason ? ` Motif : ${reason}` : ''} Modifiez-la ou contactez le support si vous pensez qu'il s'agit d'une erreur.`,
    restoredTitle: 'Votre annonce est de nouveau visible',
    restoredBody: (title) => `Notre équipe a rendu « ${title} » de nouveau visible dans les recherches.`,
    statusTitle: 'Votre annonce a été mise à jour',
    statusBody: (title, status) => `Notre équipe a marqué « ${title} » comme ${status}.`,
    deletedTitle: 'Votre annonce a été supprimée',
    deletedBody: (title, reason) => `Notre équipe a supprimé « ${title} ».${reason ? ` Motif : ${reason}` : ''}`,
    suspendedTitle: 'Votre compte a été suspendu',
    suspendedBody: (reason, contact) =>
      `Votre compte Proptriz a été suspendu. Motif : ${reason}${contact ? ` Pour faire appel, écrivez à ${contact}.` : ''}`,
    reinstatedTitle: 'Votre compte est de nouveau actif',
    reinstatedBody: (restored) =>
      restored === 1
        ? 'Votre compte Proptriz a été rétabli et 1 annonce est de nouveau visible.'
        : restored > 1
          ? `Votre compte Proptriz a été rétabli et ${restored} annonces sont de nouveau visibles.`
          : 'Votre compte Proptriz a été rétabli. Vous pouvez de nouveau vous connecter.',
  },
  digest: {
    subject: (count) => (count === 1 ? '1 nouvelle alerte sur Proptriz' : `${count} nouvelles alertes sur Proptriz`),
    heading: 'Vos alertes Proptriz',
    intro: (count) => (count === 1 ? "Vous avez 1 alerte que vous n'avez pas encore ouverte." : `Vous avez ${count} alertes que vous n'avez pas encore ouvertes.`),
    more: (count) => (count === 1 ? 'et 1 autre dans votre boîte de réception' : `et ${count} autres dans votre boîte de réception`),
    open: 'Ouvrir',
    openInbox: 'Ouvrir ma boîte de réception',
  },
  test: {
    title: 'Alerte test Proptriz',
    body: "Les alertes fonctionnent. C'est ainsi que les nouvelles annonces vous parviendront.",
  },
};

const sw: AlertCopy = {
  greeting: (name) => `Habari ${name},`,
  viewListing: 'Tazama tangazo',
  manageAlerts: 'Dhibiti arifa',
  footer: 'Unapokea ujumbe huu kwa sababu arifa zimewashwa kwenye akaunti yako ya Proptriz.',
  linkFallback: 'Kama kitufe hakifanyi kazi, fungua kiungo hiki:',

  newListing: {
    subject: (l) => `Tangazo jipya: ${l.title}`,
    heading: 'Tangazo jipya linalingana na utafutaji wako',
    intro: (searchName) =>
      searchName
        ? `Mali inayolingana na utafutaji wako uliohifadhiwa "${searchName}" imetangazwa hivi punde.`
        : 'Mali inayolingana na unachotafuta imetangazwa hivi punde.',
    pushTitle: 'Tangazo jipya kwa ajili yako',
    pushBody: (l) => `${l.title} · ${l.priceText}${where(l)}`,
  },
  enquiry: {
    subject: (l) => `Ombi jipya kuhusu ${l.title}`,
    heading: 'Kuna mtu anavutiwa na tangazo lako',
    intro: (enquirer, l) => `${enquirer} ameomba mawasiliano yako kuhusu "${l.title}".`,
    pushTitle: 'Ombi jipya',
    pushBody: (enquirer, l) => `${enquirer} anavutiwa na ${l.title}`,
  },
  expiring: {
    subject: (l, days) =>
      days <= 1 ? `Tangazo lako linaisha kesho: ${l.title}` : `Tangazo lako linaisha baada ya siku ${days}: ${l.title}`,
    heading: 'Tangazo lako linakaribia kuisha',
    intro: (l, days) =>
      days <= 1
        ? `"${l.title}" halitaonekana tena kwenye utafutaji kuanzia kesho. Lihuishe ili liendelee kuonekana.`
        : `"${l.title}" halitaonekana tena kwenye utafutaji baada ya siku ${days}. Lihuishe ili liendelee kuonekana.`,
    cta: 'Huisha tangazo',
    pushTitle: 'Tangazo linakaribia kuisha',
    pushBody: (l, days) =>
      days <= 1 ? `${l.title} linaisha kesho. Lihuishe ili liendelee kuonekana.` : `${l.title} linaisha baada ya siku ${days}. Lihuishe ili liendelee kuonekana.`,
  },
  welcome: {
    subject: 'Karibu Proptriz',
    heading: 'Karibu Proptriz',
    intro: 'Akaunti yako iko tayari. Tafuta nyumba za kupanga au kununua, hifadhi utafutaji, nasi tutakuarifu mali inayolingana itakapotangazwa.',
    cta: 'Anza kugundua',
  },
  expired: {
    pushTitle: 'Tangazo lako limeisha muda',
    pushBody: (l) => `${l.title} halionekani tena kwenye utafutaji. Lihuishe au lihariri ili litangazwe tena.`,
  },
  moderation: {
    statusName: { available: 'linapatikana', sold: 'limeuzwa', rented: 'limepangishwa', unavailable: 'halipatikani', expired: 'limeisha muda' },
    hiddenTitle: 'Tangazo lako limefichwa',
    hiddenBody: (title, reason) => `Timu yetu imeficha "${title}" kwenye utafutaji.${reason ? ` Sababu: ${reason}` : ''} Lihariri au wasiliana na huduma kwa wateja ikiwa unadhani ni kosa.`,
    restoredTitle: 'Tangazo lako linaonekana tena',
    restoredBody: (title) => `Timu yetu imefanya "${title}" lionekane tena kwenye utafutaji.`,
    statusTitle: 'Tangazo lako limesasishwa',
    statusBody: (title, status) => `Timu yetu imeweka "${title}" kuwa ${status}.`,
    deletedTitle: 'Tangazo lako limeondolewa',
    deletedBody: (title, reason) => `Timu yetu imeondoa "${title}".${reason ? ` Sababu: ${reason}` : ''}`,
    suspendedTitle: 'Akaunti yako imesimamishwa',
    suspendedBody: (reason, contact) =>
      `Akaunti yako ya Proptriz imesimamishwa. Sababu: ${reason}${contact ? ` Ili kukata rufaa, tuma barua pepe kwa ${contact}.` : ''}`,
    reinstatedTitle: 'Akaunti yako inatumika tena',
    reinstatedBody: (restored) =>
      restored === 1
        ? 'Akaunti yako ya Proptriz imerejeshwa na tangazo 1 linaonekana tena.'
        : restored > 1
          ? `Akaunti yako ya Proptriz imerejeshwa na matangazo ${restored} yanaonekana tena.`
          : 'Akaunti yako ya Proptriz imerejeshwa. Unaweza kuingia tena.',
  },
  digest: {
    subject: (count) => (count === 1 ? 'Arifa 1 mpya kwenye Proptriz' : `Arifa ${count} mpya kwenye Proptriz`),
    heading: 'Arifa zako za Proptriz',
    intro: (count) => (count === 1 ? 'Una arifa 1 ambayo bado hujaifungua.' : `Una arifa ${count} ambazo bado hujazifungua.`),
    more: (count) => (count === 1 ? 'na 1 nyingine kwenye kikasha chako' : `na ${count} nyingine kwenye kikasha chako`),
    open: 'Fungua',
    openInbox: 'Fungua kikasha changu',
  },
  test: {
    title: 'Arifa ya majaribio ya Proptriz',
    body: 'Arifa zinafanya kazi. Hivi ndivyo matangazo mapya yatakavyokufikia.',
  },
};

const COPY: Record<AlertLocale, AlertCopy> = { en, fr, sw };

export function alertCopy(locale?: AlertLocale): AlertCopy {
  return COPY[locale ?? DEFAULT_ALERT_LOCALE];
}

// ─── Links ────────────────────────────────────────────────────────────────────
// Every alert carries an https link on the public domain so that the web app,
// the Pi Browser and the future Android/iOS apps can all open it.

export function appUrl(path = '/'): string {
  const base = (process.env.APP_PUBLIC_URL || 'https://proptriz.com').replace(/\/$/, '');
  return `${base}${path.startsWith('/') ? path : `/${path}`}`;
}

export const listingUrl = (listingId: string) => appUrl(`/property/details/${encodeURIComponent(listingId)}`);
export const editListingUrl = (listingId: string) => appUrl(`/property/edit/${encodeURIComponent(listingId)}`);
export const alertSettingsUrl = () => appUrl('/profile/notifications');
export const inboxUrl = () => appUrl('/notifications');

/**
 * Link that records the open and then forwards to the alert's destination.
 * It lives on the public site (/n/:id) so the mobile apps can claim it later.
 */
export const trackedUrl = (notificationId: string, channel: 'push' | 'email') =>
  appUrl(`/n/${encodeURIComponent(notificationId)}?c=${channel}`);

/** True when `url` is an http(s) link on the public site. Alerts never lead anywhere else. */
export function isAppUrl(url: string): boolean {
  try {
    const target = new URL(url);
    const base = new URL(appUrl('/'));
    return (target.protocol === 'https:' || target.protocol === 'http:') && target.origin === base.origin;
  } catch {
    return false;
  }
}
