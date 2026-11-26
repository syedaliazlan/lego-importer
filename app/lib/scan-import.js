// app/lib/scan-import.js
//
// Checks for /api/scan-import, the endpoint the portal's staff scan page calls
// to add one set that is not on Shopify yet. Kept apart from the route so it
// can be tested without a server.

import { createHash, timingSafeEqual } from "node:crypto";

/** A shorter secret is treated as not set, so a placeholder can never open the endpoint. */
export const MIN_SECRET_LENGTH = 32;

/** A set number as the scan page sends it: 75313 or 75313-1. Nothing else is imported from here. */
const SET_NUMBER = /^\d{3,7}(-\d{1,2})?$/;

export function scanImportConfigured(secret) {
  return typeof secret === "string" && secret.length >= MIN_SECRET_LENGTH;
}

/**
 * True when the Authorization header carries the shared secret. Both sides are
 * hashed first so the comparison takes the same time whatever the lengths.
 */
export function secretMatches(authorizationHeader, secret) {
  if (!scanImportConfigured(secret)) return false;
  if (typeof authorizationHeader !== "string") return false;
  const m = /^Bearer (.+)$/.exec(authorizationHeader.trim());
  if (!m) return false;
  const given = createHash("sha256").update(m[1]).digest();
  const wanted = createHash("sha256").update(secret).digest();
  return timingSafeEqual(given, wanted);
}

/** The Retired Sets store. The app is single-merchant, installed on this store only. */
export const LIVE_STORE = "e8r0a2-fe.myshopify.com";

const MYSHOPIFY_DOMAIN = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/;

/**
 * Which store the scan page imports into: SCAN_IMPORT_SHOP if set, else the
 * live store. Named on purpose: the importer's database also holds an old
 * offline session for lego-importer.myshopify.com, and taking "the first
 * offline session" picked that one and got 404 from Shopify (26 Nov 2026).
 * Null when SCAN_IMPORT_SHOP is not a plain myshopify.com domain.
 */
export function scanImportShop(env) {
  const raw = typeof env?.SCAN_IMPORT_SHOP === "string" ? env.SCAN_IMPORT_SHOP.trim().toLowerCase() : "";
  if (!raw) return LIVE_STORE;
  return MYSHOPIFY_DOMAIN.test(raw) ? raw : null;
}

/** The set number from the request body, or null if it is not one. */
export function parseScanSetNumber(body) {
  const raw = body && typeof body === "object" ? body.setNumber : null;
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  return SET_NUMBER.test(s) ? s : null;
}
