// app/routes/api.scan-import.jsx
//
// POST /api/scan-import
//
// Called by the selling portal's staff scan page when a scanned set is not on
// Shopify: it imports ONE set exactly as the Import page would (Brickset data,
// images, barcodes, a DRAFT product stocked at every location at zero). The
// portal cannot do this itself because it has no write_publications scope.
//
// Not a Shopify-embedded request, so there is no session token: the portal
// proves itself with a shared secret (SCAN_IMPORT_SECRET, the same value on
// both Render services). With no secret set, the endpoint is closed.

/* global process */

import db from "../db.server.js";
import { unauthenticated } from "../shopify.server.js";
import { importSets } from "../lib/import-products.server.js";
import { parseScanSetNumber, scanImportConfigured, scanImportShop, secretMatches } from "../lib/scan-import.js";

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

export async function loader() {
  return json({ ok: false, message: "Use POST." }, 405);
}

export async function action({ request }) {
  if (request.method !== "POST") return json({ ok: false, message: "Use POST." }, 405);

  const secret = process.env.SCAN_IMPORT_SECRET;
  if (!scanImportConfigured(secret)) {
    return json({ ok: false, message: "The importer is not set up for the scan page yet (SCAN_IMPORT_SECRET is not set)." }, 503);
  }
  if (!secretMatches(request.headers.get("authorization"), secret)) {
    return json({ ok: false, message: "Not allowed." }, 401);
  }

  let body = null;
  try {
    body = await request.json();
  } catch {
    body = null;
  }
  const setNumber = parseScanSetNumber(body);
  if (!setNumber) return json({ ok: false, message: "Send one set number, e.g. 75313." }, 400);

  // The live store's offline session: the same token the Import page uses.
  // Named, never "the first one": an old dev store session is also stored.
  const shop = scanImportShop(process.env);
  if (!shop) return json({ ok: false, message: "SCAN_IMPORT_SHOP must be a store's myshopify.com domain." }, 503);
  const session = await db.session.findFirst({ where: { isOnline: false, shop }, select: { shop: true } });
  if (!session) return json({ ok: false, message: `The importer is not installed on ${shop}.` }, 503);

  // "Shop only" on the scan page: Point of Sale channel only, never the website.
  const shopOnly = body?.shopOnly === true;

  try {
    console.log(`[scan-import] ${setNumber} requested by the scan page${shopOnly ? " (shop only)" : ""}`);
    const result = await importSets(unauthenticated.admin(session.shop), [setNumber], process.env, { shopOnly });
    if (result.ok === false && !result.results?.length) {
      // The run stopped before creating anything (e.g. no Point of Sale channel
      // found): answer with a row so the scan page logs "not done", not "unclear".
      return json({ ...result, results: [{ id: setNumber, status: "error", errorCode: "NOT_STARTED", message: result.message }] });
    }
    return json(result);
  } catch (error) {
    console.error("[scan-import] failed:", error);
    return json({ ok: false, message: error?.message || "Unexpected server error", results: [] }, 500);
  }
}
