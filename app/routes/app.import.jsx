// app/routes/app.import.jsx

/* global process */

import { authenticate } from "../shopify.server.js";
import { importSets } from "../lib/import-products.server.js";
import { parseImportLines } from "../lib/import-input.js";

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

export async function action({ request }) {
  try {
    // FIX: authenticate first (await it)
    const auth = await authenticate.admin(request);

    const formData = await request.formData();
    const { items, errors } = parseImportLines(formData.get("ids") || "");

    // A list that cannot be read in full is not started, so a mistyped price
    // never imports a set at the wrong price or without one. Answered with 200
    // and ok:false, which the page shows in its error box.
    if (errors.length || items.length === 0) {
      return json(
        {
          ok: false,
          message: errors.length ? `Nothing was imported. ${errors.join(" ")}` : "No set numbers provided",
          importedCount: 0,
          totalRequested: items.length,
          results: [],
        },
        200
      );
    }

    const result = await importSets(auth, items, process.env, {
      shopOnly: formData.get("shopOnly") === "1",
      putOnSale: formData.get("putOnSale") === "1",
    });

    return json(result, 200);
  } catch (error) {
    console.error("Import error:", error);

    return json(
      {
        ok: false,
        message: error?.message || "Unexpected server error",
        importedCount: 0,
        totalRequested: 0,
        results: [],
      },
      500
    );
  }
}
