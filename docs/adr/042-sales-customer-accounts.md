# ADR-042 — Sales customers linked to accounts (M4.3)

Status: accepted (M4.3).

## Context

M4.2 left customers with an optional `userId` and a `PENDING_APPROVAL`
status, unused. Rule 6 of 08-sales.md is the flow that fills both: a CUSTOMER
who self-registers in auth becomes a customer waiting for staff, staff approve
(type and price list) or merge the registration into a customer that already
exists, and the account's status keeps driving whether the customer may buy.
The catalog (12-events.md) wires `auth.user.registered` and
`auth.user.status-changed` into sales and `sales.customer.approved` out to
notification.

## Decisions

**1. One consumer per producer, on `sales.auth`.**
`AuthEventsConsumer` (`IdempotentConsumer`, queue `sales.auth`, DLQ
`sales.auth.dlq`) handles both auth events, the way 12-events.md names queues
by (consumer, producer). Redelivery is deduplicated in `processed_messages`
and both statements are idempotent on their own.

**2. Registration creates a RETAIL `PENDING_APPROVAL` customer.**
The customer copies `fullName`, `email` and `phone` from the account and is
linked by `userId`. Its code is derived from the account id —
`WEB-` plus twelve hex digits of the userId — so the insert is stable and
`ON CONFLICT (user_id) DO NOTHING` makes a second event a no-op. The type and
the price list stay staff decisions (the approval RPC); RETAIL is the
placeholder that the seeded retail list prices.

**3. Account status changes move a customer only between ACTIVE and BLOCKED.**
`SUSPENDED` → `BLOCKED`, `ACTIVE` → `ACTIVE`, and only for a customer already
in one of those two states. A `PENDING_APPROVAL` customer is left alone —
activating the account is auth's decision, staff approval is sales' — and a
`MERGED` tombstone is never touched. `PENDING` from auth is ignored for the
same reason.

**4. Approval is an RPC that publishes on the transition.**
`sales.customers.approve` takes the type and the price list the staff member
chooses and the locale of the email. It refuses a customer without an account
(`not_registered`) and a tombstone (`merged_customer`), validates a price list
(`unknown_price_list`), sets ACTIVE and writes the price-list audit row in the
same transaction. `sales.customer.approved.v1` is written to the outbox only
when the customer *becomes* active and has an email: re-approving an ACTIVE
customer to change its type does not mail the customer again. This is the
first event sales publishes, so the runner now owns the outbox worker and a
confirm channel.

**5. The approval email is notification's first catalog consumer.**
`SalesEventsConsumer` (`notification.sales`) reads
`sales.customer.approved.v1`, calls `NotificationService.deliver` with the new
`CUSTOMER_APPROVED` template and the event's locale, and records the ledger
row before touching SMTP. Deduplication on `sourceEventId` makes a redelivery
one email; a failed send throws and rides the delay-queue backoff, leaving the
row FAILED for review. `SalesEventsRunner` asserts the queue, its delay queues
and the binding, and is a no-op without a broker like the OTP runner. The two
new Arabic strings are written as `\uXXXX` escapes so the source files stay
ASCII.

**6. Merge moves the account, never the documents.**
`sales.customers.merge` takes the registered customer and the target. It
clears `userId` on the source, marks it `MERGED` with `mergedIntoId`, and sets
`userId` on the target — two statements, because `customers.user_id` is
unique. Refusals are typed: `self_merge`, `merged_customer` (source),
`target_not_available` (target is a tombstone), `target_has_user` (target
linked to a different account), `not_registered` (source has no account). The
invoices, payments and ledger entries of the source stay where they were: the
design moves the identity, and rewriting documents of a different document
history is a separate decision nobody asked for.

**7. Approving with a price list is audited.**
M4.2 audits credit limits and price changes. Assigning the price list at
approval changes what the customer pays, so it writes the same `Customer`
UPDATE row with `{ priceListId: [old, new] }`. A merge writes no audit row —
it moves an account, not a price or a limit.

## Consequences

- M4.4's customer app reads a customer only when its status is ACTIVE and its
  account is ACTIVE; the marketplace refuses BLOCKED and PENDING_APPROVAL.
- M4.11's route for staff approval has the RPC it needs, plus the typed
  refusals the screen renders.
- Notification now has the pattern for every later catalog event
  (`sales.order.requested`, `sales.invoice.confirmed`, …): one consumer per
  producer queue and a template per message.
- A registration that arrives before staff ever look at it is visible in the
  default customer list (it is not MERGED) with its PENDING_APPROVAL status.
