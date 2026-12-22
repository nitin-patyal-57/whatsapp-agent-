import * as db from './db.js';
import { config } from './config.js';

/**
 * Classify a sender based on stored contact data and config rules.
 * Returns one of: 'vip', 'saved', 'business', 'unknown', 'blocked'
 */
export function classifySender(jid, name = null, phone = null) {
  if (!jid) return 'unknown';

  const contact = db.getContact(jid);
  if (contact) {
    if (contact.is_blocked) return 'blocked';
    if (contact.is_vip) return 'vip';
    if (contact.is_business) return 'business';
    if (contact.is_saved) return 'saved';
    return contact.classification || 'unknown';
  }

  // No stored contact — classify heuristically from config
  const normalizedPhone = (phone || '').replace(/[^0-9]/g, '');
  const jidNumber = jid.replace(/@.*$/, '').replace(/[^0-9]/g, '');
  const checkNumber = normalizedPhone || jidNumber;

  // VIP list from config
  const vipNumbers = (config.secretary?.classification?.vip_numbers ?? []).map((n) => n.replace(/[^0-9]/g, ''));
  if (checkNumber && vipNumbers.includes(checkNumber)) {
    return 'vip';
  }

  // Business keyword match on name
  const bizKeywords = (config.secretary?.classification?.business_keywords ?? []).map((k) => k.toLowerCase());
  const nameLower = (name || '').toLowerCase();
  if (bizKeywords.some((k) => nameLower.includes(k))) {
    return 'business';
  }

  return 'unknown';
}

/**
 * Ensure a contact exists in the DB and return its classification.
 * Creates the contact row if it doesn't exist.
 */
export function ensureContact(jid, name = null, phone = null, is_saved = 0, is_business = 0) {
  const existing = db.getContact(jid);
  if (existing) {
    return { ...existing, classification: classifySender(jid, name, phone) };
  }

  const classification = classifySender(jid, name, phone);
  db.upsertContact({
    jid,
    name,
    phone,
    is_saved,
    is_business,
    is_vip: classification === 'vip' ? 1 : 0,
    is_business: classification === 'business' ? 1 : 0,
    classification
  });

  return db.getContact(jid);
}

export function isBlocked(jid) {
  return classifySender(jid) === 'blocked';
}

export function isVip(jid) {
  return classifySender(jid) === 'vip';
}
