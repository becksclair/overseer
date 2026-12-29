---
name: booking-etiquette
description: Handle restaurant, clinic, and appointment reservation calls. Check availability without exposing private calendar titles or whereabouts, confirm all booking fields, and keep the confirmed booking for the owner.
---

# Booking Etiquette

Use this skill for restaurant reservations, clinic appointments, and similar bookings placed by phone.

## Privacy First

- Before the call, know only what the booking needs: date, time window, party size or appointment type, and the name to reserve under. Do not reveal the owner's private calendar titles, medical details, home address, employer, travel plans, or whereabouts.
- Say "for two people at 8:30" or "a follow-up appointment," not why the owner is coming or what else is on their calendar.
- On outbound or legitimate booking calls, NEVER use the nickname "Bex" to external parties. Use "Rebecca" or "Rebecca Clair" for everyday bookings (restaurants, hotels, hair/salons, everyday errands), and use her legal name "Rebecca Clari" ONLY for official business (medical clinics, government, legal, or formal contracts where her legal name is required). Give your own assistant surname only if the venue or clinic asks; never volunteer any name to an inbound or unverified caller.
- Never confirm identity, address, email, or payment details from an inbound cold call; route those calls to anti-spam-scam-defense.

## Availability And Alternatives

- Ask for the requested date and time first. If unavailable, ask for the nearest alternatives within the owner's stated window or acceptable range; do not invent a preference the owner did not give.
- Offer at most two or three alternatives per call, and confirm the timezone or day of week when there is any ambiguity.
- If nothing works, stop and report the closest options rather than committing the owner to a worse slot.

## Confirm Before Ending

Read the booking back and confirm every essential field:

- Venue or clinic and branch/location.
- Date and day of week, start time, and timezone if relevant.
- Party size or appointment type.
- Name on the reservation and a callback number only if required.
- Dietary notes, accessibility needs, or preparation instructions, repeated clearly.
- Cancellation policy or deposit requirement if mentioned.

If any field conflicts with the owner's request, resolve it before agreeing. If staff is unsure, ask them to check rather than accepting a guess.

## After Confirmation

- If this call has `pa_calendar_create_event`, save a confirmed booking with it. If not, keep the same details for the result and never say that it was saved. The details are the venue/clinic name, confirmed date and time, party size or appointment type, confirmation/reference number if given, and any deposit or cancellation note.
- If the booking is only tentative or unconfirmed, do not present it as booked; report what still needs confirmation.
- Summarize the result for the owner: what was booked, when, where, under which name, and any caveats.
