// app/lib/import-products.server.js

import { fetchSet } from "./brickset.server.js";
import { bricksetBarcodes, describeBarcodes } from "./barcodes.js";
import { describeStocking, stockedAtLabels } from "./inventory-locations.js";
import {
  CONSTRUCTION_TOYS_CATEGORY_ID,
  activateProduct,
  addProductTags,
  attachImages,
  checkProductExists,
  chooseChannels,
  createProduct,
  describeClientError,
  duplicateCheckFailedMessage,
  getActiveLocations,
  getAvailableChannels,
  getSalesChannels,
  leftoverDraftMessage,
  possibleDraftMessage,
  publishToChannels,
  setUpNewVariant,
  setVariantPrice,
} from "./shopify-product.server.js";

/**
 * Tag on a shop-only import, added only once Shopify has confirmed it is on
 * the Point of Sale channel alone. The portal's scan page reads it as "on the
 * tills, not the website" (it cannot read sales channels itself), and it finds
 * them all in the admin when they move to the website later.
 */
export const SHOP_ONLY_TAG = "shop-only";

/**
 * Build the Shopify product input for a Brickset set.
 * Pure, so the title and description shape can be checked without any I/O.
 * @param {object} set - normalised set from fetchSet()
 * @param {string} cleanSetNum - set number without the -1 variant suffix
 * @param {object} env - process.env
 */
export function buildSetProductInput(set, cleanSetNum, env = {}) {
  const title = [`${set.name} ${cleanSetNum}`, set.theme && `${set.theme}`, "LEGO"]
    .filter(Boolean)
    .join(" | ");

  const detailsLines = [];
  if (set.year) detailsLines.push(`<li><strong>Year:</strong> ${set.year}</li>`);
  if (set.pieces) detailsLines.push(`<li><strong>Pieces:</strong> ${set.pieces}</li>`);
  if (set.theme) detailsLines.push(`<li><strong>Theme:</strong> ${set.theme}</li>`);
  if (set.subtheme) detailsLines.push(`<li><strong>Subtheme:</strong> ${set.subtheme}</li>`);

  const descriptionParts = [`<p><strong>${set.name} (${set.set_num})</strong></p>`];
  if (detailsLines.length) descriptionParts.push(`<ul>${detailsLines.join("")}</ul>`);
  if (set.description) descriptionParts.push(`<p>${set.description}</p>`);

  // Metafield types must match the definitions in Shopify. brickset.year is an
  // Integer and brickset.pieces is a single line text field.
  const metafields = [
    { namespace: "brickset", key: "set_number", type: "single_line_text_field", value: set.set_num },
    { namespace: "brickset", key: "theme", type: "single_line_text_field", value: set.theme || "" },
    { namespace: "brickset", key: "subtheme", type: "single_line_text_field", value: set.subtheme || "" },
    { namespace: "brickset", key: "year", type: "number_integer", value: set.year ? String(set.year) : null },
    // custom.year_released exists on the live theme but not on dev. A missing
    // definition is tolerated by createProduct().
    { namespace: "custom", key: "year_released", type: "number_integer", value: set.year ? String(set.year) : null },
    { namespace: "brickset", key: "pieces", type: "single_line_text_field", value: set.pieces ? String(set.pieces) : "" },
    { namespace: "brickset", key: "brickset_url", type: "single_line_text_field", value: set.bricksetURL || "" },
    { namespace: "brickset", key: "source", type: "single_line_text_field", value: "brickset" },
    { namespace: "brickset", key: "imported_at", type: "date_time", value: new Date().toISOString() },
  ];

  const tags = ["brickset-imported"];
  if (set.year) tags.push(`year:${set.year}`);

  return {
    title,
    descriptionHtml: descriptionParts.join("\n"),
    vendor: set.theme || env.DEFAULT_VENDOR || "LEGO", // theme doubles as vendor
    productType: "Sets",
    category: CONSTRUCTION_TOYS_CATEGORY_ID,
    status: "DRAFT",
    tags,
    metafields,
  };
}

/**
 * Import multiple LEGO sets and create Shopify draft products using Brickset data.
 *
 * Options, both off by default so a plain import behaves as it always has:
 *   shopOnly  - publish to the Point of Sale channel only (tills, not the
 *               website), then tag it "shop-only". If the Point of Sale
 *               channel cannot be found nothing is imported at all.
 *   putOnSale - a set that was given a price goes ACTIVE once its price,
 *               channels and stock tracking are all confirmed. A set with no
 *               price always stays a draft, so nothing goes on sale at £0.
 *
 * @param {Object} auth - authenticate.admin(request)
 * @param {Array<string | {id: string, price?: string|null}>} ids - set IDs (e.g. "40760-1"),
 *   or {id, price} with price as "4.99" (import-input.js)
 * @param {Object} env - process.env
 * @param {{shopOnly?: boolean, putOnSale?: boolean}} [options]
 */
export async function importSets(auth, ids, env, { shopOnly = false, putOnSale = false } = {}) {
  const { admin } = await auth;

  const results = [];
  let importedCount = 0;

  // A plain import reads the channel ids exactly as it always has; only a
  // shop-only import needs their names, to find Point of Sale.
  const channels = shopOnly
    ? chooseChannels(await getSalesChannels(admin), { shopOnly: true }, env)
    : { ok: true, ids: await getAvailableChannels(admin), label: "every sales channel" };
  if (!channels.ok) {
    // Never fall back to every channel: that would put a shop-only set on the website.
    return {
      ok: false,
      message: `Nothing was imported: ${channels.message}. The shop-only import needs the Point of Sale channel.`,
      importedCount: 0,
      totalRequested: ids.length,
      results: [],
    };
  }
  // Every active location, read once per run: each new product is stocked at
  // all of them at zero so the POS never asks "stock at this location?".
  const locations = await getActiveLocations(admin);

  for (const item of ids) {
    const rawId = typeof item === "object" && item !== null ? item.id : item;
    const price = typeof item === "object" && item !== null && item.price ? String(item.price) : null;
    const setNum = String(rawId || "").trim();
    if (!setNum) {
      results.push({
        id: rawId,
        status: "error",
        errorCode: "INVALID_SET_NUMBER",
        message: "Empty or invalid set number",
      });
      continue;
    }

    // Set once the product exists, so a failure after that point can name
    // the draft it left behind.
    let createdProduct = null;

    try {
      console.log(`[${setNum}] Starting import...`);

      let set;
      try {
        set = await fetchSet(setNum, env);
      } catch (err) {
        console.error(`[${setNum}] Failed to fetch from Brickset:`, err.message);
        results.push({
          id: setNum,
          status: "error",
          errorCode: "BRICKSET_FETCH_ERROR",
          message: `Failed to fetch set data from Brickset: ${err.message}`,
        });
        continue;
      }

      // The clean set number (without -1) is the SKU and goes in the title.
      const cleanSetNum = set.set_num_clean || set.set_num.replace(/-1$/, "");

      const existingProduct = await checkProductExists(admin, cleanSetNum);
      if (!existingProduct.checked) {
        // Fail closed: importing blind could duplicate a product the shop has.
        results.push({
          id: setNum,
          status: "error",
          errorCode: "DUPLICATE_CHECK_FAILED",
          message: duplicateCheckFailedMessage({ sku: cleanSetNum, importId: setNum, error: existingProduct.error }),
        });
        continue;
      }
      if (existingProduct.exists) {
        console.log(`[${setNum}] Product already exists with SKU ${cleanSetNum}: ${existingProduct.title}`);
        results.push({
          id: setNum,
          status: "skipped",
          errorCode: "DUPLICATE_SKU",
          message: `Product already exists with SKU "${cleanSetNum}": "${existingProduct.title}" (Status: ${existingProduct.status})`,
          existingProductId: existingProduct.productId,
          existingProductTitle: existingProduct.title,
          existingProductStatus: existingProduct.status,
        });
        continue;
      }

      const productInput = buildSetProductInput(set, cleanSetNum, env);

      const created = await createProduct(admin, productInput, setNum);
      if (!created.ok) {
        results.push({
          id: setNum,
          status: "error",
          errorCode: created.errorCode,
          message: created.mayExist
            ? possibleDraftMessage({ title: productInput.title, importId: setNum, reason: created.reason })
            : created.message,
        });
        continue;
      }

      const { productId, title: productTitle } = created;
      createdProduct = { productId, title: productTitle };
      console.log(`[${setNum}] Product created: ${productTitle}`);

      // Every barcode Brickset knows goes onto the variant with its type
      // (EAN for UK/EU boxes, UPC for North American boxes) so the set scans
      // at Shopify POS whichever box is on the counter. Left empty when
      // Brickset has neither, which the result message below flags.
      const barcodes = bricksetBarcodes({ ean: set.ean, upc: set.upc });

      // Barcodes, SKU, tracking, then stock at every active location at zero.
      // The SKU goes on before stocking (see setUpNewVariant). A barcode, SKU,
      // tracking or stocking failure is reported on this row, never fatal.
      const setup = await setUpNewVariant(admin, {
        productId,
        sku: cleanSetNum,
        barcodes,
        locations,
        label: setNum,
      });
      if (!setup.ok) {
        results.push({
          id: setNum,
          status: "error",
          errorCode: setup.errorCode,
          message: leftoverDraftMessage({ title: productTitle, productId, importId: setNum, reason: setup.message }),
          shopifyProductId: productId,
          shopifyProductTitle: productTitle,
        });
        continue;
      }
      const { stocking, warnings, barcodesWritten, tracked } = setup;
      const rowWarnings = [...warnings];

      let priceSet = false;
      if (price) {
        priceSet = await setVariantPrice(admin, { productId, variantId: setup.variantId, price, label: setNum });
        if (!priceSet) rowWarnings.push(`price not set: set it to £${price} in Shopify`);
      }

      const published = channels.ids.length
        ? await publishToChannels(admin, { productId, channelIds: channels.ids, label: setNum })
        : false;
      if (shopOnly && !published) {
        rowWarnings.push("not on the tills yet: open it in Shopify and tick Point of Sale under Sales channels");
      }
      // The tag says "on the tills only", so it goes on only once that is true.
      if (shopOnly && published) {
        const tagged = await addProductTags(admin, { productId, tags: [SHOP_ONLY_TAG], label: setNum });
        if (!tagged.ok) {
          rowWarnings.push(`not tagged ${SHOP_ONLY_TAG} (${tagged.message}): add the tag in Shopify so the scan page shows it as shop only`);
        }
      }

      const attachedCount = await attachImages(admin, {
        productId,
        title: productInput.title,
        imageUrls: set.gallery,
        label: setNum,
      });

      // Last, so the set only goes live once its price, channels, stock
      // tracking and images are on. Without tracking it could be sold with
      // none in stock, so it stays a draft (the scan page refuses it too).
      let onSale = false;
      if (putOnSale && price) {
        if (!priceSet) {
          rowWarnings.push("left as a draft because the price did not save");
        } else if (!published) {
          rowWarnings.push("left as a draft because it could not be put on its sales channels");
        } else if (!tracked) {
          rowWarnings.push("left as a draft because stock tracking is off");
        } else {
          const activated = await activateProduct(admin, { productId, label: setNum });
          onSale = activated.ok;
          if (!activated.ok) {
            rowWarnings.push(
              activated.unclear
                ? `Shopify did not answer, so it MAY be on sale (${activated.message}): check its status in Shopify`
                : `left as a draft: Shopify did not put it on sale (${activated.message})`
            );
          }
        }
      }

      importedCount += 1;

      // Note which barcodes Brickset supplied so missing ones surface in the UI.
      const barcodeNote = !barcodes.length
        ? "no barcode in Brickset"
        : barcodesWritten
          ? `barcodes ${describeBarcodes(barcodes)}`
          : `barcodes ${describeBarcodes(barcodes)} NOT written`;
      const stockingNote = stocking.ok
        ? describeStocking(stocking)
        : `stock locations need checking (${stocking.message})`;

      const warningNote = rowWarnings.length ? `, ${rowWarnings.join(", ")}` : "";

      results.push({
        id: setNum,
        status: "created",
        errorCode: null,
        message: `${productTitle} (${setNum}): ${attachedCount} images, ${barcodeNote}, ${stockingNote}${warningNote}`,
        shopifyProductTitle: productTitle,
        shopifyProductId: productId,
        imageCount: attachedCount,
        ean: set.ean || null,
        upc: set.upc || null,
        barcodes,
        // No barcode on the variant means the tills and the scan page cannot scan it.
        noBarcode: !barcodes.length || !barcodesWritten,
        price: priceSet ? price : null,
        onSale,
        channels: published ? channels.label : "no sales channel",
        stockedAt: stockedAtLabels(stocking),
        stockingError: stocking.ok ? null : stocking.message,
        warnings: rowWarnings,
      });
    } catch (err) {
      const errorMessage = describeClientError(err);
      console.error(`[${setNum}] Import failed:`, errorMessage);

      if (createdProduct) {
        results.push({
          id: setNum,
          status: "error",
          errorCode: "IMPORT_STOPPED_AFTER_CREATE",
          message: leftoverDraftMessage({
            title: createdProduct.title,
            productId: createdProduct.productId,
            importId: setNum,
            reason: `the import stopped part way (${errorMessage})`,
          }),
          shopifyProductId: createdProduct.productId,
          shopifyProductTitle: createdProduct.title,
        });
        continue;
      }

      let errorCode = "UNKNOWN_ERROR";

      if (errorMessage.includes("Brickset") || errorMessage.includes("brickset")) {
        errorCode = "BRICKSET_FETCH_ERROR";
      } else if (errorMessage.includes("product") && errorMessage.includes("create")) {
        errorCode = "PRODUCT_CREATE_ERROR";
      } else if (errorMessage.includes("variant")) {
        errorCode = "VARIANT_UPDATE_ERROR";
      } else if (errorMessage.includes("SKU") || errorMessage.includes("sku")) {
        errorCode = "SKU_SET_ERROR";
      } else if (errorMessage.includes("inventory")) {
        errorCode = "INVENTORY_ERROR";
      } else if (errorMessage.includes("sales channel") || errorMessage.includes("publish")) {
        errorCode = "SALES_CHANNEL_ERROR";
      } else if (errorMessage.includes("image") || errorMessage.includes("media")) {
        errorCode = "IMAGE_ERROR";
      }

      results.push({ id: setNum, status: "error", errorCode, message: errorMessage });
    }
  }

  return {
    ok: true,
    importedCount,
    totalRequested: ids.length,
    results,
  };
}
