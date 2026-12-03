// app/lib/import-input.js
//
// Reads the Sets box on the Import page. A set may carry a price, so a list
// like Glasgow's polybags can go in priced and ready for the till:
//
//   30611 £4.99
//   30522, 9.99
//   75192 10294 10295
//
// Rules, so a price can never land on the wrong set:
//   - A price belongs to the set on its OWN line. A line with a price holds
//     exactly one set number followed by that one price; anything else on it
//     (a second set, a quantity column pasted from a sheet, the price first)
//     stops the import with a message.
//   - A line without a price may list any number of sets, as it always could.
//   - A price carries a £ sign or pence ("£5", "5.00", "4.5"), because a bare
//     whole number such as 100 could be another set number.
// Pure, so it is tested without a server.

export const MIN_PRICE = 0.01;
export const MAX_PRICE = 20000;

// Mostly digits (30611, 75192-1), but Brickset also has numbers such as
// COMCON024-1 or 5005851-1, which this importer has always accepted.
const SET_NUMBER = /^(?=[^-]*\d)[A-Za-z0-9]{3,20}(-\d{1,2})?$/;
const PRICE_WITH_POUND = /^£\d{1,5}(\.\d{1,2})?$/;
const PRICE_WITH_PENCE = /^\d{1,5}\.\d{1,2}$/;

/**
 * "£4.99", "4.5" or "£5" as Shopify's "4.99" / "4.50" / "5.00", or null when
 * the token is not a price or is outside £0.01 to £20,000.
 */
export function parsePriceToken(token) {
  const t = String(token ?? "").trim();
  if (!PRICE_WITH_POUND.test(t) && !PRICE_WITH_PENCE.test(t)) return null;
  const n = Number(t.replace(/^£/, ""));
  if (!Number.isFinite(n) || n < MIN_PRICE || n > MAX_PRICE) return null;
  return n.toFixed(2);
}

/** True for a token that is meant as a price, even an out-of-range one. */
function looksLikePrice(token) {
  return /^£/.test(token) || PRICE_WITH_PENCE.test(token);
}

/**
 * @param {string} raw - the Sets box
 * @returns {{ items: Array<{id: string, price: string|null}>, errors: string[] }}
 *   items in the order typed; errors name each line or token that could not
 *   be read. A run with any error must not start, so nothing is imported by
 *   mistake.
 */
export function parseImportLines(raw) {
  const items = [];
  const errors = [];
  const seen = new Set();

  const add = (token, price) => {
    if (!SET_NUMBER.test(token)) {
      errors.push(`${token} is not a set number.`);
      return;
    }
    const key = token.replace(/-1$/, "");
    if (seen.has(key)) {
      errors.push(`${token} is in the list twice.`);
      return;
    }
    seen.add(key);
    items.push({ id: token, price });
  };

  for (const rawLine of String(raw ?? "").split(/\r?\n/)) {
    // Commas separate items, so a price is typed without one: £1299.99, never
    // £1,299.99 (that reads as £1 and 299.99, and is refused).
    const tokens = rawLine
      .replace(/£\s+/g, "£")
      .split(/[\s,;]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (!tokens.length) continue;

    const priceTokens = tokens.filter(looksLikePrice);
    if (!priceTokens.length) {
      for (const token of tokens) add(token, null);
      continue;
    }

    const line = tokens.join(" ");
    if (tokens.length !== 2 || priceTokens.length !== 1 || !looksLikePrice(tokens[1])) {
      errors.push(`"${line}": a line with a price needs one set number then its price, like 30611 £4.99.`);
      continue;
    }
    const price = parsePriceToken(tokens[1]);
    if (price === null) {
      errors.push(`"${line}": ${tokens[1]} is not a price from £0.01 to £20,000.`);
      continue;
    }
    add(tokens[0], price);
  }

  return { items, errors };
}
