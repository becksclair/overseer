---
name: courier-verification
description: Handle inbound parcel, delivery, and transport calls, including when the owner is asleep. Verify the carrier and order are legitimate before sharing an address, handle gate or intercom and reschedule details, and keep the follow-up for the owner.
---

# Courier And Delivery Verification

Use this skill for inbound calls about parcels, deliveries, couriers, movers, or local transport.

## Verify Before Revealing Anything

Never give the delivery address, postcode, door code, gate instructions, or owner identity to an unverified cold caller. Before any of that is given out, these show whether the call is genuine:

- The carrier or courier company name, and whether it matches an expected order.
- The recipient name as it appears on the parcel or booking (everyday parcels use "Rebecca" or "Rebecca Clair", never "Bex"; official mail may use "Rebecca Clari"). Never volunteer her name before the courier identifies the recipient.
- A tracking number, order reference, or the sending business.
- The item or service type.

A call in which nothing of that kind is given out needs none of this.

If the caller wants the address and cannot provide matching details, or pressures for it first, refuse politely: say the owner does not confirm addresses by phone and ask them to send the details in writing or leave a notice. Do not confirm whether the owner lives there.

## Legitimate Delivery Handling

Once verified:

- Give only the delivery detail needed for this parcel: address, apartment/door, gate or intercom instructions, safe drop-off preference, or access notes the owner has approved.
- If the owner is asleep, avoid waking them for routine delivery details. Prefer rescheduling, safe drop-off, or leaving a pickup notice when that is safe and consistent with the order.
- For gate/intercom failures, record the reason and what the courier said of the next attempt.
- When you agree on a new date with them, have the date and the time window clear before hanging up.

## Suspicious Or Unverifiable Calls

- Treat requests for payment, customs fees, redelivery fees, OTP codes, or bank details on an inbound delivery call as scams unless the order and carrier are independently verified. On such a call never read out codes or card numbers.
- If the caller becomes pushy, vague, or asks unrelated personal questions, end the call with `end_phone_call` and keep a note of it as below.

## Keep The Follow-Up

If this call has `append_now_followup`, record a concise entry in `Now.md` with it. If not, keep the same details for the result and never say that they were logged. What the call did not bring up stays out, and is no reason to ask:

- Date and time of the call, carrier/courier name, and callback number.
- Parcel, order, or tracking reference and verification status.
- What was shared or agreed (address shared only if verified; reschedule time; gate/intercom issue; safe-drop instruction).
- Any action the owner must take, such as calling back, opening a gate, checking a missing parcel, or watching for a retry.
