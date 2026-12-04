# ADR-085 — Self-service account deletion anonymises in place (P0.8)

Status: accepted (P0.8).

## Context

The customer app needs `DELETE /v1/me`: a customer must be able to leave, and
the platform must stop holding their credentials and contact details without
breaking the financial record. The `users.id` and the sales `customers.id`
are soft references copied into ledger entries, orders, invoices, payments,
returns and document snapshots; a hard delete would either orphan those rows
or force a cross-service cascade. The two services also own separate
databases, so there is no distributed transaction that could delete auth and
sales rows atomically.

Two facts decide the shape:

1. Ledger integrity is non-negotiable. The balance of a customer in a currency
   is the sum of its ledger entries, and documents keep the name/phone they
   were issued with.
2. A customer with money outstanding or an order in flight cannot become an
   anonymous counterparty: the balance would lose its owner and the order
   would either be stranded or post against an erased row.

## Decisions

**1. Anonymise, never delete.** The auth `users` row and the sales
`customers` row stay, with stable placeholders and no PII: the email becomes
`deleted-<userId>@deleted.invalid` (RFC 2606 reserved TLD), the phone becomes a
non-routable `+0…` number, the name becomes `Deleted user` / `Deleted customer
<code>`, the customer status becomes `BLOCKED`, the auth status `SUSPENDED`,
and the credit terms are dropped. The customer `code` stays because it is
business data that keeps two erased rows distinguishable.

**2. Sales answers the eligibility question; auth performs the erasure.**
`DELETE /v1/me` first calls `sales.customers.deletion-check`. It sums the
ledger per currency — `balance_not_zero` if any sum is non-zero, so a credit in
SYP never cancels a debt in USD — and counts orders still `DRAFT`,
`REQUESTED`, `CONFIRMED` or `PARTIALLY_INVOICED` (`open_orders`). A user with no
customer record may delete: that is the ordinary "registered, never linked"
account.

**3. The auth erasure is one transaction.** `auth.user.delete` writes the
anonymised user, deletes permission rows, scrubs every past `auth_events.email`,
calls `revokeAllSessions`, scrubs the refresh tokens' IP/user-agent/device
fields, writes an `ACCOUNT_DELETED` audit row and publishes
`auth.user.deleted.v1` through the outbox — all together. A half-erased account
cannot commit.

**4. Sales anonymises its own row on the event.** `auth.user.deleted.v1`
carries the `userId` alone (the erased data must not travel through the broker
again). The existing `sales.auth` consumer updates the customer master row in
place: PII columns null, name derived from the code, credit terms dropped,
status `BLOCKED`. The ledger, orders, invoices, payments and returns are not
touched, and neither are the immutable document snapshots.

**5. Only CUSTOMER may self-delete.** STAFF and ADMIN accounts are retired
through user management; letting the customer app remove the last admin would
lock the tenant out. The refusal is `403 account_not_deletable` and the auth
handler also checks the role, not just the gateway.

**6. The token dies immediately.** Revoking every refresh token emits the
user-wide `auth.session.revoked.v1`, so the gateway's revocation store rejects
the still-valid access token on the next request. The caller is expected to
discard its token pair on the 200.

## Consequences

- The financial history stays complete and auditable; a re-registration with
  the same real email creates a new user and a new customer, and never re-links
  the erased row.
- The pre-flight check is not a distributed lock. A staff-side write that
  starts between the check and the erasure can still land; the window is small,
  the account is suspended and blocked immediately afterwards, and the
  alternative (a two-service saga with compensating holds) is disproportionate
  for a customer-initiated action.
- Some PII remains by design in immutable document snapshots
  (`Invoice.customerName`, `customerPhone`) and in sign-in security audit rows
  without the address. Those are the records the law requires; the docs state
  the retention explicitly.
- Notification delivery rows are an operational send ledger, not linked by
  `userId`; the deletion event does not rewrite them. A future delivery
  registry should store `userId` so a privacy sweep can reach it.
- The `ACCOUNT_DELETED` audit value is added by a migration
  (`20261203120000_account_deleted`); adding a value to a Postgres enum cannot
  be rolled back, so a rollback of the feature leaves the harmless value in
  place.
