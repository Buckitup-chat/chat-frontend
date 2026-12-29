# Task: acquaintance record

Two people who confirmed each other in person (the optical handshake,
`task-handshake-pq2.md`) can make a record, signed by both identity keys,
saying that they know each other. Either of them can later hand that record
to a third party, who checks both signatures against the two public identity
cards and learns that both signed it. This document is the specification to
implement, in the SDK (`Buckitup-chat/pq-library`) and in this application.

## 1. What the record proves, and what it does not

- **It proves** that the two identities named in it both signed the same
  statement: "we know each other", with a time and an optional purpose. A
  third party needs nothing from the server but the two public cards.
- **It does not prove** a physical meeting. The optical channel is checked by
  the two participants and by nobody else; two people in agreement can make
  a record without ever meeting. The record made right after a handshake and
  the record made a year later from the contact page are equally strong to a
  third party; the handshake is what makes the *participants* sure of each
  other's keys, and the record needs only those keys.
- **Its time is what the two signers agreed to.** The proposer puts it in,
  the countersigner sees it before signing. Nothing in the record itself
  proves when it was signed; a third party who first sees it at time X only
  knows it existed by X.
- **It is private until sent.** The record lives in each participant's
  encrypted User Storage; nothing is published. The server sees ordinary
  encrypted messages and an encrypted slot. A record a participant has sent
  to someone cannot be taken back, so the consent screen (§7) says so.

A record is made between confirmed contacts only, in either direction, over
the dialog between them: both are online right after a handshake, and the
dialog works asynchronously for a record made later.

## 2. The record

| Field | Bytes | Content |
|---|---|---|
| `version` | 1 | `1` |
| `lo`, `hi` | 130 + 130 | The two `user_hash`es in string order (the handshake transcript orders its parties the same way) |
| `time` | 8 | Unix seconds, big-endian, chosen by the proposer |
| `nonce` | 16 | Random; the record's identity, so two records of one pair on one day stay apart |
| `handshake` | 32 | `SHA-256(T)` of the handshake transcript the record follows, or 32 zero bytes for a record made later |
| `purpose` | 2 + n | Length-prefixed UTF-8, at most 140 code points, may be empty: "met at the conference", "delivery received" |

Signed bytes: `'buckitup/acquaintance/v1\n' ‖ version ‖ lo ‖ hi ‖ time ‖ nonce ‖ handshake ‖ purpose`.
The tag keeps the signature from meaning anything under another protocol;
every field but the last is fixed-length, and the last is length-prefixed.

Each party signs these bytes with its identity key (ML-DSA-87, the key whose
public half is the card's `sign_pkey`). A complete record is the fields with
both signatures, `sig_lo` and `sig_hi`; a record with one signature is an
offer. Two signatures are 2 × 4627 bytes; a complete record is about 12.5 KB
in base64.

A record verifies when, for each party, the card under that `user_hash`
verifies (`verifyUserCard`) and the party's signature verifies under its
`sign_pkey`; `version` is 1; `purpose` is within its length; `time` is not
later than the verifier's clock plus five minutes. A deleted (retracted) card
still verifies the signature; the verdict carries the card's state so the
reader can say "identity since retracted".

## 3. Messages

Two content parts (SDK `content`; the content codec's rules are the chat
repo's `docs/pq/invariants/07_content_polymorphism.md`), carried by ordinary
dialog messages, so the signature and transport of the message come for free
and the server sees a normal row:

```
{"acquaintance_offer":  [version, lo, hi, time, nonce_b64, handshake_b64, purpose, sig_b64]}
{"acquaintance_record": [version, lo, hi, time, nonce_b64, handshake_b64, purpose, sig_lo_b64, sig_hi_b64]}
```

`sig_b64` of an offer is the sender's signature; the receiver knows which of
`lo`/`hi` the sender is from the message's author. Base64 without padding, as
the other key-carrying parts. A malformed part decodes as `unknown` of its
type and is not acted on.

In the dialog between `lo` and `hi` both parts are service messages: the feed
shows no row (`src/lib/data/hiddenMessages.ts`, label "Hidden message:
acquaintance record"), the checkpoint comparison names them, as for the key
deliveries. The same `acquaintance_record` part in any other dialog is shown
as a card (§6): that is how a record reaches a third party. One rule, derived
from the content: hidden if and only if the dialog's two parties are the
record's parties.

## 4. Sequence

1. **Offer.** The proposer's application builds the record (`time` = now,
   fresh `nonce`, `handshake` when it follows a handshake, the `purpose` the
   user typed), signs it and sends `acquaintance_offer` to the contact. The
   offer is kept as a durable intent for 24 hours: the record coming back
   closes it, a new offer to the same contact replaces it, and after 24 hours
   it is dropped.
2. **Consent.** The receiver's application verifies the sender's signature
   under the sender's card. It accepts an offer only from a contact confirmed
   in person on this side, with `time` within 24 hours of its own clock and
   not more than five minutes ahead of it; anything else is logged and
   ignored, the proposer makes a new offer. An accepted offer opens the
   consent screen (§7) with the proposer's time and purpose.
3. **Record.** On consent the receiver signs the same bytes and sends
   `acquaintance_record` with both signatures. On decline it sends nothing;
   the offer expires on the proposer's side.
4. **Both keep it.** Each side verifies the complete record (§2) and writes
   it to its `acquaintances` slot (§5). The proposer's intent is closed by
   the record whose `nonce` it carries.

**Crossing offers.** Right after a handshake both consent screens appear at
once, and both users may consent; later, both may press "Confirm
acquaintance" within the same minute. An application that holds an open offer
of its own to a contact and receives that contact's offer keeps the offer
from the party with the lower `user_hash` (`lo`) and drops the other: `hi`'s
application countersigns `lo`'s offer and forgets its own, `lo`'s ignores
`hi`'s offer and waits for the record. No consent is asked twice: the consent
already given covers the offer that wins.

**After a handshake.** The consent screen appears on both sides once the
handshake is `confirmed` and the contact is written, while `T` is still in
memory; `handshake` = `SHA-256(T)`. If the user declines or closes the modal,
nothing is sent. Any later record of the pair has `handshake` zero.

## 5. Storage

Slot `acquaintances` in User Storage, written by entry:

```json
{ "$keyed": ["records"],
  "records": { "<nonce_b64>": { "version": 1, "lo": "u_…", "hi": "u_…", "time": 1767000000,
                                 "handshake": "<b64 or empty>", "purpose": "…",
                                 "sig_lo": "<b64>", "sig_hi": "<b64>" } } }
```

Only complete records are stored; offers live in the outbox and the intent
store. The slot syncs through the server like the others, so every device of
the account holds the records. Deleting a record deletes the entry; it does
not reach the other participant or anyone the record was sent to. Deleting
the contact leaves the records.

## 6. Showing a record to a third party

From the contact page (§7) the user picks a record and a contact to send it
to; the application sends the `acquaintance_record` part in that dialog, as a
message of its own. The recipient's feed shows a card:

- "**A** and **B** confirmed on *date* that they know each other", the
  purpose under it when there is one;
- each party named from the recipient's own contacts when present, otherwise
  by the card's name with the `user_hash` prefix, with a mark when the party
  is a contact the recipient confirmed in person;
- the verdict: *verified* (both cards verify, both signatures hold),
  *cannot verify yet* (a card is not available — the registry fetches it and
  the card updates), *invalid* (a signature or card does not hold); with
  "identity since retracted" when a card is deleted.

Cards come from the card registry (`src/lib/data/cardRegistry.ts`), which
already fetches and verifies `user_cards` rows; nothing is trusted from the
message itself.

## 7. Screens

- **Consent screen** (its own modal, `Modal_AcquaintanceConsent.vue`), the
  only place a record is signed. It opens in three ways: after a handshake
  on both sides (before the contact page opens), from the contact page, and
  from an incoming offer. It shows who with, the time (the proposer's when
  countersigning), a purpose field (free text when proposing, read-only when
  countersigning), and the explanation: "Anyone you send this record to will
  know that you two confirmed each other on this date. A record you have sent
  cannot be taken back." Buttons: "Make record" (or "Sign" for an offer) and
  "Not now". Closing is "Not now".
- **Contact page**: a section "Acquaintance records" listing the records of
  this pair by date with purpose, each with "Send to…" and "Delete"; a button
  "Confirm acquaintance" for confirmed contacts, opening the consent screen.
  An incoming offer shows here and as a dot on the dialog until answered or
  expired.
- **Feed card** (§6) in a dialog that is not the pair's.

## 8. Code layout

SDK, `Buckitup-chat/pq-library`, a minor release:

- `src/acquaintance.ts` — pure functions: `acquaintanceBytes(fields)`,
  `newAcquaintance({ parties, time, purpose, handshake? })` (orders the
  parties, draws the nonce), `signAcquaintance(fields, identity)`,
  `countersign`, `verifyAcquaintance(record, cards)` returning the verdict of
  §2 per party, `offerFromPart` / `recordFromPart` and back.
- `src/content.ts` — the two parts, their encoding and decoding, `isKeyPart`-
  style predicate `isAcquaintancePart`; the two types added to the chat
  repo's `07_content_polymorphism.md`.
- `docs/acquaintance.md`; CHANGELOG.

Application:

- `src/lib/acquaintance/` — the flow of §4: offers as durable intents,
  acceptance rules, the crossing rule, writing the slot, reading records of a
  pair.
- `src/lib/data/hiddenMessages.ts` — the rule of §3.
- `Modal_AcquaintanceConsent.vue`; the contact page section; the feed card
  component; the handshake modal opens the consent screen on `confirmed`.
- Signing uses the account's identity signer (`signPq` of the handshake
  identity, `EncryptionManagerPQ`); no second key path.

## 9. Tests

SDK:

- golden vector: fixed fields → canonical bytes (hex) and both signatures
  verify; each field changed (party order, time, nonce, handshake, purpose,
  version, tag) breaks the signature;
- wrong key, swapped signatures, a purpose over 140 code points, time in the
  future, a retracted card (verifies, state reported);
- parts: encode/decode round trip, malformed arrays decode as `unknown`.

Application (fake server, two clients, as `tests/qrHandshake*.test.js`):

- offer → consent → record: both slots hold the same record, the intent
  closes;
- crossing offers: both consent at once, exactly one record, from `lo`'s
  offer;
- an offer from a contact not confirmed on this side, a stale offer, an
  offer ahead of the clock: ignored, nothing signed;
- decline: nothing sent, the offer expires;
- hidden in the pair's dialog, shown as a card in a third dialog;
- third-party card: verified / cannot verify (card not yet fetched, then
  updates) / invalid (tampered signature) / retracted;
- the slot survives a reload and appears on a second device of the account.

## 10. Acceptance

- Two confirmed contacts make a record from the contact page without being
  online at the same time.
- Right after a handshake both see the consent screen; consenting on both
  sides yields one record on each.
- A record sent to a third contact shows there as verified, with the names
  the recipient knows the parties by.
- A changed byte anywhere in a forwarded record shows as invalid.
- No `acquaintance_*` row is distinguishable to the server from any other
  message; no record is published.

## 11. Out of scope

- Publishing records or a directory of them on the server; revocation beyond
  deleting one's own copy.
- Records of more than two parties.
- Presence at a point of service (the venue visit flow is a different
  mechanism with its own document).
- Records between contacts not confirmed in person.
- Anchoring the time with the server or a chain.
