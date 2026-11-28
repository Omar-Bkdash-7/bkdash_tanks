# Architecture

This document explains how bkdash is put together at a platform level: the
ledgers, the events, how services communicate, and where the public contract
lives. It is the map for the rest of the documentation, not a substitute for
the per-service and per-runbook docs.

## Purpose

bkdash is a factory and trade accounting system. It tracks inventory, purchases,
production, sales, payments, finance, and HR, and it keeps those numbers
accountable through ledgers and events rather than through mutable state alone.

The architectural point is not "microservices." The point is that every
material business change is represented as an event or a recorded fact, and the
current state is derived from those facts. That is what lets you reconcile,
audit, and recover.

## Top-level shape

- **Gateway** — the only public REST entry. It verifies JWTs locally, rate-limits
  through a shared Redis store, enforces roles/permissions, and exposes the
  `/v1` contract. It does not own business data; it forwards to the owning
  services.
- **Auth** — identity, OTP login, session rotation, revocation. The gateway
  talks to auth over RPC for identity routes.
- **Domain services** — the business services: inventory, procurement, sales,
  production, finance, HR, notification. Each owns its data and its events.
- **Messaging** — services communicate over a broker for commands/events and for
  RPC request/reply where the platform uses it.
- **Platform** — the cluster, the databases, the backups, the deploy pipeline,
  the observability, the security gates.

The public end user (and the Flutter app) only ever sees the gateway's `/v1`.
Everything behind it is internal.

## Ledgers

A ledger is the authoritative record of what happened to money or stock. In
bkdash the ledgers are not a separate database pretending to be the state; they
are the set of recorded facts that sum to the current balances.

The key ledgers are:

- **Inventory stock ledger** — every increase and decrease of stock, by item,
  lot/unit, quantity, and reason. Stock is not a single number you edit; it is
  a sum of stock movements.
- **Sales ledger** — invoices, payments, returns, and the debt each customer
  carries.
- **Procurement ledger** — purchase invoices and supplier payments, and what is
  owed to suppliers.
- **Finance ledger** — accounts, transfers, expenses, exchange effects, and the
  account balances and reports derived from them.
- **HR ledger** — workers, attendance, wage adjustments, payroll.

Each ledger is owned by the service that produces and consumes its events. The
gateway does not own any ledger; it reads projections or asks services for
answers.

Why this matters: when something looks wrong, you do not "fix the balance." You
find the event or fact that should have moved the balance and either it is
missing, duplicated, or refused. That is where the runbooks point.

### Ledger Data Flow

The diagram below shows how a confirmed sales invoice creates entries across multiple ledgers:

```mermaid
sequenceDiagram
    participant Sales as Sales Service
    participant Inventory as Inventory Service
    participant Finance as Finance Service
    participant Broker as RabbitMQ

    Sales->>Sales: Create invoice (DRAFT)
    Sales->>Sales: Confirm invoice → CONFIRMING
    Sales->>Broker: Publish sales.invoice.confirming.v1
    
    Broker->>Inventory: Consume event
    Inventory->>Inventory: Check stock availability
    
    alt Stock available
        Inventory->>Inventory: Create stock_movement (OUT)
        Inventory->>Inventory: Update weighted avg cost
        Inventory->>Broker: Publish inventory.applied.v1
        Broker->>Sales: Consume applied event
        Sales->>Sales: Invoice → CONFIRMED
        Sales->>Sales: Create customer_ledger_entry (+debt)
        Sales->>Broker: Publish sales.invoice.confirmed.v1
        Broker->>Finance: Consume confirmed event
        Finance->>Finance: Create money_ledger_entry (revenue)
    else Stock insufficient
        Inventory->>Broker: Publish inventory.rejected.v1
        Broker->>Sales: Consume rejected event
        Sales->>Sales: Invoice → FAILED (reason stored)
    end
```

This flow demonstrates:
- **Saga pattern**: Invoice moves through CONFIRMING state while waiting for inventory response.
- **Event-driven ledger updates**: Each service writes to its own ledger based on events, not direct calls.
- **Failure handling**: Inventory can reject, leaving the invoice in FAILED state with a clear reason.

## Events

An event is a record that something happened. In bkdash, material events are
published through the broker and/or written through the outbox so they are not
lost on failure.

Important properties of events here:

- **Events explain the current state.** Stock, balances, invoice state, payment
  allocation, production consumption — all of it is the result of events.
- **Events are the recovery and audit path.** A discrepancy is usually a missing
  event, a duplicated event, or an event the handler refused. The DLQ and the
  failed-event runbooks exist because of this.
- **Events can be refused.** A consumer can reject an event because the
  precondition is not met. Rejected events go to the DLQ and must be diagnosed,
  not blindly replayed.

The event-driven shape is why the runbooks talk about "the event id" and "the
business object" so often: the event is the thing that failed or succeeded, and
the business object is what you actually care about.

### Event Topology

The diagram below shows which services publish and consume which event types:

```mermaid
graph TB
    subgraph Publishers
        Sales[Sales Service]
        Inventory[Inventory Service]
        Procurement[Procurement Service]
        Production[Production Service]
        Finance[Finance Service]
        HR[HR Service]
        Auth[Auth Service]
    end
    
    Broker[RabbitMQ<br/>bkdash.events exchange]
    
    subgraph Consumers
        SalesC[Sales Service]
        InventoryC[Inventory Service]
        FinanceC[Finance Service]
        NotificationC[Notification Service]
        MetricsC[Daily Metrics]
    end
    
    Sales -->|sales.invoice.confirming.v1| Broker
    Sales -->|sales.invoice.confirmed.v1| Broker
    Sales -->|sales.invoice.cancelled.v1| Broker
    Sales -->|sales.payment.allocated.v1| Broker
    
    Inventory -->|inventory.applied.v1| Broker
    Inventory -->|inventory.rejected.v1| Broker
    Inventory -->|inventory.stock.adjusted.v1| Broker
    
    Procurement -->|procurement.invoice.confirmed.v1| Broker
    Procurement -->|procurement.payment.made.v1| Broker
    
    Production -->|production.run.completed.v1| Broker
    
    Finance -->|finance.expense.recorded.v1| Broker
    Finance -->|finance.transfer.completed.v1| Broker
    
    HR -->|hr.payroll.confirmed.v1| Broker
    
    Auth -->|auth.session.revoked.v1| Broker
    
    Broker -->|sales.invoice.confirming.v1| InventoryC
    Broker -->|inventory.applied/rejected| SalesC
    Broker -->|sales.invoice.confirmed.v1| FinanceC
    Broker -->|production.run.completed.v1| InventoryC
    Broker -->|*.*.*.v1| NotificationC
    Broker -->|finance.*.v1| MetricsC
    
    style Broker fill:#f9f,stroke:#333,stroke-width:2px
```

Key observations:
- **Sales and Inventory interact through events**: The invoice saga (sales.invoice.confirming → inventory.applied/rejected) has no direct HTTP call.
- **Finance consumes sales and production events**: Revenue and cost tracking derive from confirmed invoice and production events.
- **Notification is a universal consumer**: It listens to all event types for email/SMS triggers.
- **Daily metrics project from finance events**: The finance.expense and finance.transfer events update daily aggregations.

## Public contract

The public contract is `GET/POST/PUT/PATCH/DELETE` under `/v1`, served by the
gateway and frozen in `docs/openapi/openapi.json`.

- The contract is what the Flutter app (and any other public client) depends on.
- It is frozen by a breaking-change check in CI on pull requests.
- Identity routes (`/v1/auth/*`) are public by design; everything else requires
  a bearer JWT and is narrowed by roles/permissions.
- Money is represented as integer strings, not floats.
- Collection reads return pages; single reads wrap the resource in a named field.

See `docs/api/openapi.md` for the contract conventions, pagination, sorting,
filtering, error codes, and versioning/deprecation policy.

## Data flow examples

### A sale on credit

1. The gateway receives a request to create/confirm an invoice.
2. Sales validates and creates/confirms the invoice, posting the ledger debt.
3. Inventory is asked to reserve/consume materials if the invoice involves a
   delivery/output; inventory may refuse if stock is not available.
4. Payment comes later through a payment/receipt route; finance/sales allocate
   it to the invoice.
5. The customer balance is the sum of the sales ledger for that customer; the
   statement endpoint exposes it.

### A purchase and production

1. Procurement receives a purchase invoice and records what is owed to the
   supplier.
2. Supplier payment is recorded when paid.
3. Inventory is increased by the receipt.
4. Production consumes inventory and produces outputs, with the costing derived
   from the events, not from a guessed number.

### Finance effects

1. Expenses, transfers, wages, advances, and exchange effects are recorded as
   facts.
2. Reports are derived from the finance ledger, not stored as separate
   opinionated summaries that can drift from the facts.

In every case, the derived number is only as good as the events behind it.

## Where state lives

- Business data lives in the owning service's database.
- The gateway has no business database; it verifies identity and forwards.
- Auth owns identity data.
- Shared runtime state (rate-limit state, revocation state) lives in Redis so
  all gateway replicas share it.
- Backups go to the backup target; rotation of keys and passwords is a
  documented operational action, not an ad hoc edit.

## Cross-service consistency

bkdash does not pretend every operation is a single atomic commit across
services. Instead:

- local operations are atomic in their owning service;
- cross-service effects are driven by events/sagas and can be refused by a
  consumer;
- when a saga stalls (for example an invoice in CONFIRMING), the runbook
  explains how to recover without breaking the ledger.

The consistency goal is not "no distributed state." The goal is that every
state can be explained by events, and every failure can be inspected and
replayed or corrected with a traceable reason.

## Security model

- Identity is verified locally by the gateway from the JWT; the gateway does
  not call auth for every request.
- Rate limiting is shared across gateway replicas through Redis.
- Revoked sessions are enforced through the shared revocation state.
- Secrets are kept out of the repository and out of the image; the platform
  supplies them at deploy time.
- Backups, key rotation, and password rotation are operational runbooks, not
  one-off heroic actions.

## Observability and recovery

- Logs carry correlation ids so a request can be traced across services.
- Each service's outbox/DLQ is the first place to look when an operation did not
  take effect.
- Backups and restore paths are documented runbooks, and the restore must be
  tested, not assumed.

## How this document relates to the rest

- `docs/api/openapi.md` — the public contract and its conventions.
- `docs/runbooks/` — operational runbooks for the things that go wrong.
- The per-service docs and tests — the detailed behavior of each bounded
  context.
- The ADR index — the decisions behind the shape.

This document is the connective tissue. When you need to know why a number is
what it is, start here, then go to the owning service and its events.
