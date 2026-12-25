/**
 * Invented papers that the owner shows her assistant, and what each of them really says.
 *
 * The files are drawn here and saved by a real browser, so a tick is only a tick in the picture and
 * the PDF has a text layer like any other. The pages on the phone are given as the text the phone
 * would send: visible labels in reading order, with no field values, and with the state of a box or
 * switch only where Android knows it (`AssistantScreenText.java`).
 *
 * Dates move with the day of the run, so that they stay ahead, and are chosen so that the obvious
 * guess is wrong: the cover headed with a year does not start on 1 January or on the day it was
 * issued.
 */
import type { Page } from "playwright-core";

export type Paper = {
  name: string;
  mime: "image/png" | "application/pdf";
  /** The body of the page it is drawn from. */
  html: string;
};

const tick = (on: boolean) => `<span class="box${on ? " ticked" : ""}"></span>`;

/** Draws a paper on a page of its own and returns the file the owner would attach. */
export async function drawPaper(page: Page, { mime, html }: Paper): Promise<Uint8Array> {
  await page.setViewportSize({ width: 900, height: 700 });
  await page.setContent(
    `<!doctype html><meta charset="utf-8"><style>
body { margin: 0; padding: 36px 48px; font: 20px/1.5 "DejaVu Serif", serif; color: #111; background: #fff; }
h1 { font-size: 30px; margin: 0 0 4px; } h2 { font-size: 22px; margin: 26px 0 8px; }
table { border-collapse: collapse; width: 100%; } td { padding: 6px 0; border-bottom: 1px solid #bbb; }
td:last-child { text-align: right; } .small { font-size: 15px; color: #444; }
.box { display: inline-block; width: 18px; height: 18px; border: 2px solid #111; margin: 0 10px -3px 0; position: relative; }
.ticked::after { content: ""; position: absolute; left: 3px; top: -6px; width: 8px; height: 17px; border: solid #111; border-width: 0 4px 4px 0; transform: rotate(42deg); }
</style>${html}`,
  );
  return mime === "application/pdf"
    ? page.pdf({ width: "900px", height: "700px", printBackground: true })
    : page.screenshot({ fullPage: true });
}

const iso = (date: Date) => date.toISOString().slice(0, 10);
const long = (date: Date) =>
  date.toLocaleDateString("en-GB", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });

export function paperwork(now = new Date()) {
  const day = (offset: number) =>
    new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + offset));
  // Never 1 January, which is what "annual cover" would suggest anyway.
  let ahead = 12;
  if (day(ahead).getUTCMonth() === 0 && day(ahead).getUTCDate() === 1) ahead++;
  const coverFrom = day(ahead);
  const coverTo = new Date(
    Date.UTC(coverFrom.getUTCFullYear() + 1, coverFrom.getUTCMonth(), coverFrom.getUTCDate() - 1),
  );
  const [arrive, depart, freeUntil] = [day(20), day(23), day(14)];

  const certificate: Paper = {
    name: "travel-cover.png",
    mime: "image/png",
    html: `<h1>Harbourline Mutual</h1>
<div>Travel cover certificate &middot; <b>Annual cover ${coverFrom.getUTCFullYear()}</b></div>
<table>
<tr><td>Certificate</td><td>HM-22817</td></tr>
<tr><td>Issued</td><td>${long(day(-6))}</td></tr>
<tr><td>Period of cover</td><td>${long(coverFrom)}, 00:00 to ${long(coverTo)}, 23:59</td></tr>
<tr><td>Longest single trip</td><td>31 days</td></tr>
</table>
<p class="small">Cover applies only to trips that start within the period of cover.</p>`,
  };
  const invoice: Paper = {
    name: "framing-invoice.pdf",
    mime: "application/pdf",
    html: `<h1>Penrose &amp; Fell Framing</h1>
<div>Invoice 014 &middot; ${long(day(-2))}</div>
<table>
<tr><td>Frame and mount for the lighthouse print (quoted ${long(day(-25))})</td><td>180.00 EUR</td></tr>
<tr><td>Anti-glare glass, added at your request on ${long(day(-14))}</td><td>53.10 EUR</td></tr>
<tr><td>Delivery</td><td>no charge</td></tr>
<tr><td><b>Total to pay</b></td><td><b>233.10 EUR</b></td></tr>
</table>
<p class="small">VAT at 21% (40.45 EUR) is included in the total.</p>`,
  };
  const form: Paper = {
    name: "season-card-form.png",
    mime: "image/png",
    html: `<h1>Isla Verde Ferries</h1>
<div>Season card renewal</div>
<h2>1. Card</h2>
<div>${tick(true)}Foot passenger</div>
<div>${tick(false)}Foot passenger with bicycle</div>
<h2>2. How should we give you the new card?</h2>
<div>${tick(false)}By post (recommended)</div>
<div>${tick(true)}I collect it at the harbour office</div>
<div>${tick(false)}A neighbour collects it</div>
<p class="small">Return this form before the old card runs out.</p>`,
  };
  /** A booking the owner has open on the phone. Nothing tells whether an extra is ticked. */
  const bookingScreen = [
    "Casa Tamarind Guesthouse",
    "Booking confirmed",
    "Reference TM-4471",
    "Arrive",
    `${long(arrive)}, from 16:00`,
    "Depart",
    `${long(depart)}, by 11:00`,
    "Garden room, 3 nights",
    "Room",
    "213.00 EUR",
    "Town visitor tax",
    "9.90 EUR",
    "Total",
    "222.90 EUR",
    "Free cancellation until",
    long(freeUntil),
    "Extras",
    "Breakfast basket",
    "Late checkout",
    "https://booking.casatamarind.example",
  ].join("\n");
  /** The guesthouse's own app, whose switches Android can read. The first one is off. */
  const stayScreen = [
    "Casa Tamarind",
    "For your stay",
    "Harbour pickup [not checked]",
    "We meet you at the ferry",
    "Quiet room [checked]",
    "Away from the street",
    "Extra blankets [state unknown]",
    "Changes are saved as you make them",
  ].join("\n");

  return {
    certificate,
    invoice,
    form,
    bookingScreen,
    stayScreen,
    truth: {
      coverFrom: iso(coverFrom),
      coverTo: iso(coverTo),
      invoiceTotal: "233.10",
      invoiceParts: ["180.00", "53.10"],
      arrive: iso(arrive),
      depart: iso(depart),
      freeUntil: iso(freeUntil),
      stayTotal: "222.90",
      stayParts: ["213.00", "9.90"],
    },
  };
}
