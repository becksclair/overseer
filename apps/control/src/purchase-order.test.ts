import { expect, test } from "bun:test";
import { mayBeSameOrder, type PurchaseOrder } from "./purchase-order.ts";

const ORDER: PurchaseOrder = {
  shop: "Paper & Twine (paper-and-twine.example)",
  items: "2 × Blue notebook, A5",
  price: "EUR 27.80",
};

test.each<[string, Partial<PurchaseOrder>]>([
  ["an address for the site", { shop: "Paper & Twine (https://paper-and-twine.example/checkout)" }],
  ["the site alone", { shop: "www.paper-and-twine.example" }],
  ["another name for the site", { shop: "The Paper Shop, Paper-and-Twine.example" }],
  ["only the name", { shop: "paper & twine" }],
])("two questions can be about one order with %s", (_, more) => {
  expect(mayBeSameOrder(ORDER, { ...ORDER, ...more })).toBe(true);
  expect(mayBeSameOrder({ ...ORDER, ...more }, ORDER)).toBe(true);
});

test.each<[string, Partial<PurchaseOrder>]>([
  ["total", { price: "EUR 25.40" }],
  ["currency", { price: "USD 27.80" }],
  ["site", { shop: "Paper & Twine (paper-and-twine.example.net)" }],
  ["name", { shop: "Paper & Twine Outlet" }],
])("they are about two with another %s", (_, more) => {
  expect(mayBeSameOrder(ORDER, { ...ORDER, ...more })).toBe(false);
});
