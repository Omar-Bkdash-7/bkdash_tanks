# Implementation Plan: M0.7.2 — EventConsumer with retries and DLQ, RPC client and server

## Context

Building on M0.7.1 (topology and publisher), this task implements:
1. **EventConsumer**: abstract base class with retry policy (4 attempts: 1 + 3 retries after 5s/30s/5min, then DLQ)
2. **RpcClient**: request/reply over RabbitMQ with Direct Reply-To and timeout handling
3. **RpcServer**: helper to serve RPC handlers on a dedicated queue

All classes use manual ack, are NOT NestJS decorated services, and follow the patterns established in `publisher.ts`.

## Plan

- [ ] 1. Create EventConsumer abstract base class in `libs/messaging/src/consumer.ts`.
      Implements manual ack (noAck: false), prefetch 10, retry logic with x-retry-count header tracking.
      Processing flow: parse JSON → validate envelope → call abstract handleEnvelope() → on success ack, on failure route to delay queue (attempts 0-2) or DLQ (attempt 3+) → always ack, never nack.
      DLQ messages preserve all original headers + add x-retry-count and x-error-reason.
      Poison messages (invalid JSON/envelope) go straight to DLQ without retries.
      Expose start() returning consumerTag and stop(consumerTag) methods.
      Files: `libs/messaging/src/consumer.ts`
      Verify: Read the file and confirm it matches the design.

- [ ] 2. Write unit tests for EventConsumer in `libs/messaging/src/consumer.spec.ts`.
      Mock amqplib Channel with vi.fn() stubs.
      Test cases: invalid JSON → DLQ + ack (no retry), invalid envelope → DLQ + ack (no retry), handler success → ack only, handler fails on attempt 0 (no x-retry-count header) → publish to delay queue delays[0] (5s) + ack, handler fails on attempt 1 (x-retry-count=1) → delay queue delays[1] (30s) + ack, handler fails on attempt 2 (x-retry-count=2) → delay queue delays[2] (5min) + ack, handler fails on attempt 3 (x-retry-count=3) → DLQ + ack.
      All tests verify channel.nack is never called.
      Files: `libs/messaging/src/consumer.spec.ts`
      Verify: `npm test -- consumer.spec` passes all tests.

- [ ] 3. Create RpcClient class in `libs/messaging/src/rpc-client.ts`.
      Constructor takes channel and optional timeoutMs (default 5000).
      Uses Direct Reply-To queue ('amq.rabbitmq.reply-to') with one long-lived consumer started in start() method (noAck: true).
      Pending map: Map<correlationId, { resolve, reject, timer }>.
      request<T>(exchange, routingKey, payload, options?) method: generates unique correlationId (use newEventId from contracts), publishes with replyTo: 'amqp.rabbitmq.reply-to', returns promise that resolves with parsed reply data or rejects with error message or timeout.
      On reply: parse JSON, find pending entry by correlationId, check if error field present → reject, else resolve with result/data.
      Timeout cleanup: clear timer, remove from pending map, reject promise.
      stop() method: cancel the consumer.
      Support concurrent requests (multiple pending entries).
      Files: `libs/messaging/src/rpc-client.ts`
      Verify: Read the file and confirm it matches the design.

- [ ] 4. Write unit tests for RpcClient in `libs/messaging/src/rpc-client.spec.ts`.
      Mock amqplib Channel with vi.fn() stubs.
      Test cases: request resolves when reply arrives with matching correlationId, request rejects after timeout and cleans up pending map, concurrent requests (3+) each get their own reply without cross-contamination, error response from server rejects the client promise with error message.
      Files: `libs/messaging/src/rpc-client.spec.ts`
      Verify: `npm test -- rpc-client.spec` passes all tests.

- [ ] 5. Create RpcServer class in `libs/messaging/src/rpc-server.ts`.
      Constructor takes channel.
      serve<Req, Res>(queue, handler) method: asserts queue (durable: false for RPC), sets prefetch(1), starts consumer (noAck: false).
      For each message: parse JSON → call handler(parsed) → on success publish reply { result: response } to message.properties.replyTo with message.properties.correlationId → on error publish reply { error: err.message } to replyTo with correlationId → ack the request message → all replies have contentType: 'application/json'.
      Returns consumerTag.
      stop(consumerTag) method: cancel consumer.
      Files: `libs/messaging/src/rpc-server.ts`
      Verify: Read the file and confirm it matches the design.

- [ ] 6. Write unit tests for RpcServer in `libs/messaging/src/rpc-server.spec.ts`.
      Mock amqplib Channel with vi.fn() stubs.
      Test cases: successful handler sends result reply and acks request, handler throws sends error reply and acks request, invalid JSON in request sends error reply and acks request.
      Files: `libs/messaging/src/rpc-server.spec.ts`
      Verify: `npm test -- rpc-server.spec` passes all tests.

- [ ] 7. Write integration tests for EventConsumer in `libs/messaging/src/consumer.int-spec.ts`.
      Use startRabbitMq() from @bkdash/testing with short delays (retryDelaysMs: [100, 200, 500]).
      Setup: connect amqplib, setupTopology with one binding, create concrete consumer subclass that tracks call count.
      Test cases: failing handler reaches DLQ after exactly 4 attempts (verify call count = 4), successful handler is consumed once and acked (call count = 1), poison message (invalid JSON) goes straight to DLQ without retries (call count = 0), poison message (invalid envelope) goes straight to DLQ without retries (call count = 0).
      Use testTimeout: 10000ms per test (allows time for 3 retries with delays 100/200/500ms).
      Files: `libs/messaging/src/consumer.int-spec.ts`
      Verify: `npm run test:int -- consumer.int-spec` passes all tests.

- [ ] 8. Write integration tests for RPC in `libs/messaging/src/rpc.int-spec.ts`.
      Use startRabbitMq() from @bkdash/testing.
      Setup: connect amqplib, start RpcClient and RpcServer.
      Test cases: RPC times out when no server exists (use short timeoutMs: 500, expect rejection), concurrent RPC calls (3+) each get the correct reply (verify payload matching), error from server handler rejects the client promise with the error message.
      Files: `libs/messaging/src/rpc.int-spec.ts`
      Verify: `npm run test:int -- rpc.int-spec` passes all tests.

- [ ] 9. Update exports in `libs/messaging/src/index.ts`.
      Add exports for: EventConsumer (abstract class), RpcClient, RpcServer, plus any necessary types (EventConsumerOptions, RpcClientOptions, etc.).
      Files: `libs/messaging/src/index.ts`
      Verify: `npm run typecheck` passes with no errors.

- [ ] 10. Run full verification suite.
       Execute in order: `npm run lint` (fix any oxlint errors), `npm run typecheck` (fix any TypeScript errors), `npm test` (fix any unit test failures), `npm run test:int` (fix any integration test failures), `npm run build` (fix any build errors).
       All commands must pass cleanly.
       Files: N/A (verification only)
       Verify: All five commands exit with code 0.

## Implementation Notes

### EventConsumer Retry Logic
- **x-retry-count header**: Read from message.properties.headers['x-retry-count'] (number or undefined).
  - First delivery (no header or 0): attempt = 0
  - After first retry (header = 1): attempt = 1
  - After second retry (header = 2): attempt = 2
  - After third retry (header = 3): attempt = 3 → exhausted, go to DLQ
- **Incrementing**: When publishing to delay queue, set x-retry-count to current value + 1 in the headers.
- **Never nack**: Always call channel.ack(message) after routing to delay queue or DLQ. The message leaves the main queue immediately.
- **DLQ routing**: Use channel.sendToQueue(dlqName, message.content, { headers: {...originalHeaders, 'x-retry-count': count, 'x-error-reason': reason}, persistent: true }).

### RPC Direct Reply-To
- Queue name: `'amq.rabbitmq.reply-to'` (RabbitMQ pseudo-queue for efficient reply-to pattern)
- Start one consumer in start() method with noAck: true (replies don't need ack)
- Match replies by correlationId from message.properties
- Clean up timeout timer when reply arrives or when timeout fires

### TypeScript Patterns
- Use `unknown` for JSON parsing, never `any`
- All imports must use `.js` extension (ESM)
- Follow the coding style in `publisher.ts` exactly
- Abstract method signature: `protected abstract handleEnvelope(envelope: EventEnvelope): Promise<void>`

### Test Patterns
- Unit tests: mock channel methods with `vi.fn()`, simulate message arrival by calling consumer callback with fake Message objects
- Integration tests: use real RabbitMQ from startRabbitMq(), real amqplib connections, short delays (100-500ms), generous timeouts (10000ms)
- Verify no nack calls in unit tests: `expect(channel.nack).not.toHaveBeenCalled()`

### Files Modified
- New files: consumer.ts, consumer.spec.ts, consumer.int-spec.ts, rpc-client.ts, rpc-client.spec.ts, rpc-server.ts, rpc-server.spec.ts, rpc.int-spec.ts
- Modified: index.ts (exports)

### Verification Commands
- Lint: `npm run lint` from repo root
- Typecheck: `npm run typecheck` from repo root
- Unit tests: `npm test` from repo root
- Integration tests: `npm run test:int` from repo root
- Build: `npm run build` from repo root

## Dependencies
- Task M0.7.1 completed (topology.ts, publisher.ts, envelope.ts, startRabbitMq exist)
- amqplib, @bkdash/contracts, @bkdash/testing available

## Success Criteria
- All 10 steps completed
- All tests pass (unit + integration)
- No lint or typecheck errors
- Build succeeds
- Consumer retries exactly 4 times before DLQ
- RPC client handles timeouts and concurrent requests correctly
- RPC server handles errors without crashing
