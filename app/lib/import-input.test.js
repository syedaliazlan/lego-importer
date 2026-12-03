import { test } from "node:test";
import assert from "node:assert/strict";
import { parseImportLines, parsePriceToken } from "./import-input.js";
import { channelName, chooseChannels } from "./shopify-product.server.js";

test("prices need a £ or pence and are stored as Shopify writes them", () => {
  assert.equal(parsePriceToken("£4.99"), "4.99");
  assert.equal(parsePriceToken("£5"), "5.00");
  assert.equal(parsePriceToken("4.5"), "4.50");
  assert.equal(parsePriceToken("10.00"), "10.00");
  assert.equal(parsePriceToken("100"), null, "a bare whole number is a set number, not a price");
  assert.equal(parsePriceToken("£0"), null);
  assert.equal(parsePriceToken("£0.00"), null);
  assert.equal(parsePriceToken("£20000.01"), null);
  assert.equal(parsePriceToken("£20000"), "20000.00");
  assert.equal(parsePriceToken("4.999"), null);
});

test("one set per line, with or without a price", () => {
  const { items, errors } = parseImportLines("30611 £4.99\n30522, 9.99\n75192-1\n10236-1  £ 349.99\n30625\t4.5\r\n30626 £5\r\n");
  assert.deepEqual(errors, []);
  assert.deepEqual(items, [
    { id: "30611", price: "4.99" },
    { id: "30522", price: "9.99" },
    { id: "75192-1", price: null },
    { id: "10236-1", price: "349.99" },
    { id: "30625", price: "4.50" },
    { id: "30626", price: "5.00" },
  ]);
});

test("the old comma and space separated lists still read the same", () => {
  const { items, errors } = parseImportLines("10236-1\n75192-1\n8038-1, 71043-1\n\n10294 10295");
  assert.deepEqual(errors, []);
  assert.deepEqual(items.map((i) => i.id), ["10236-1", "75192-1", "8038-1", "71043-1", "10294", "10295"]);
  assert.ok(items.every((i) => i.price === null));
});

test("a long plain list is not capped (as before)", () => {
  const many = Array.from({ length: 120 }, (_, i) => String(30000 + i)).join("\n");
  const { items, errors } = parseImportLines(many);
  assert.deepEqual(errors, []);
  assert.equal(items.length, 120);
});

test("Brickset numbers with letters are still accepted", () => {
  const { items, errors } = parseImportLines("COMCON024-1\n5005851-1");
  assert.deepEqual(errors, []);
  assert.deepEqual(items.map((i) => i.id), ["COMCON024-1", "5005851-1"]);
});

test("a price never carries over to a set on another line", () => {
  // Review 3 Dec: the old token parser gave 30611 £4.99 and 30522 £5.99 here.
  const r = parseImportLines("30611\n£4.99 30522\n£5.99 30523");
  assert.equal(r.errors.length, 2);
  assert.match(r.errors[0], /"£4.99 30522": a line with a price needs one set number then its price/);
  assert.match(r.errors[1], /"£5.99 30523"/);
});

test("a sheet row with a quantity column is refused, never read as set 100 at £4.99", () => {
  const r = parseImportLines("30611\t100\t4.99");
  assert.equal(r.errors.length, 1);
  assert.match(r.errors[0], /needs one set number then its price/);
  assert.ok(!r.items.some((i) => i.id === "100"));
});

test("anything unclear stops the whole list", () => {
  assert.match(parseImportLines("£4.99 30611").errors[0], /needs one set number then its price/);
  assert.match(parseImportLines("30611 £4.99 £5.99").errors[0], /needs one set number then its price/);
  assert.match(parseImportLines("30611 30612 £4.99").errors[0], /needs one set number then its price/);
  assert.match(parseImportLines("30611 £0").errors[0], /£0 is not a price/);
  assert.match(parseImportLines("30611 £25000").errors[0], /is not a price/);
  assert.match(parseImportLines("polybag").errors[0], /not a set number/);
  assert.match(parseImportLines("polybag £4.99").errors[0], /not a set number/);
  assert.match(parseImportLines("30611\n30611-1").errors[0], /in the list twice/);
  assert.match(parseImportLines("30611 £1,299.99").errors[0], /needs one set number then its price/, "a comma in a price is refused, not misread silently");
});

const read = {
  ok: true,
  channels: [
    { id: "A", title: "Channel Catalog 1 for Online Store" },
    { id: "B", title: "Channel Catalog 2 for Point of Sale" },
    { id: "C", title: "Channel Catalog 3 for Shop" },
  ],
};

test("channel names come from the catalog title", () => {
  assert.equal(channelName("Channel Catalog 292399382903 for Point of Sale"), "Point of Sale");
  assert.equal(channelName("Channel Catalog 330920591735 for Retiredsets.Co.Uk Headless"), "Retiredsets.Co.Uk Headless");
});

test("a normal import publishes everywhere; shop only picks Point of Sale alone", () => {
  assert.deepEqual(chooseChannels(read, {}, {}), { ok: true, ids: ["A", "B", "C"], label: "every sales channel" });
  assert.deepEqual(chooseChannels(read, { shopOnly: true }, {}), { ok: true, ids: ["B"], label: "Point of Sale only" });
});

test("shop only never falls back to every channel", () => {
  assert.equal(chooseChannels({ ok: false, message: "boom" }, { shopOnly: true }, {}).ok, false);
  const noPos = { ok: true, channels: read.channels.filter((c) => c.id !== "B") };
  assert.equal(chooseChannels(noPos, { shopOnly: true }, {}).ok, false);
  const twoPos = { ok: true, channels: [...read.channels, { id: "D", title: "Channel Catalog 4 for Point of Sale" }] };
  assert.equal(chooseChannels(twoPos, { shopOnly: true }, {}).ok, false);
  const lookalike = { ok: true, channels: [{ id: "E", title: "Channel Catalog 5 for Point of Sale Plus" }] };
  assert.equal(chooseChannels(lookalike, { shopOnly: true }, {}).ok, false);
});

test("POS_PUBLICATION_ID names the channel outright, and must be a real one", () => {
  assert.deepEqual(chooseChannels(read, { shopOnly: true }, { POS_PUBLICATION_ID: "B" }).ids, ["B"]);
  assert.equal(chooseChannels(read, { shopOnly: true }, { POS_PUBLICATION_ID: "Z" }).ok, false);
});

test("POS_PUBLICATION_ID set to another channel (the website, say) is refused, never used", () => {
  const web = chooseChannels(read, { shopOnly: true }, { POS_PUBLICATION_ID: "A" });
  assert.equal(web.ok, false);
  assert.match(web.message, /is the Online Store channel, not Point of Sale/);
  assert.equal(chooseChannels(read, { shopOnly: true }, { POS_PUBLICATION_ID: "C" }).ok, false);
});
