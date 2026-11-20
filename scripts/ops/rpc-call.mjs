#!/usr/bin/env node
/**
 * scripts/ops/rpc-call.mjs — ONE request/reply over RabbitMQ from a one-shot pod.
 *
 * The monitors are RPCs, not HTTP routes: `sales.returns.monitor`,
 * `sales.invoices.monitor` and the `paidAmount` reconciliation are called by a
 * CronJob, with no gateway, no JWT and no browser in the path. A Job runs this
 * script inside the service image, which already speaks the broker:
 *
 *   node scripts/ops/rpc-call.mjs sales.returns.monitor '{"olderThanMinutes":15}'
 *
 * The transport is the platform's (12-events.md "synchronous requests"): a
 * direct reply-to consumer on the SAME channel that publishes, one correlation
 * id per call, JSON in and JSON out.
 *
 * Environment:
 *   RPC_RABBITMQ_URL   amqp://… (fallbacks: SALES_RABBITMQ_URL, RABBITMQ_URL)
 *   RPC_TIMEOUT_MS     how long to wait for the reply (default 20000)
 *
 * Exit codes: 0 the service answered `ok: true`, 1 it answered `ok: false`
 * (a business refusal the operator must see in the Job's status), 2 no usable
 * answer (broker, timeout, unparseable reply), 64 bad usage.
 */
import { randomUUID } from 'node:crypto';
import amqp from 'amqplib';

const USAGE = "usage: rpc-call.mjs <queue> ['<json-object>']";
const REPLY_QUEUE = 'amq.rabbitmq.reply-to';

function fail(code, message) {
  console.error(`rpc-call: ${message}`);
  process.exit(code);
}

const [queue, payloadText = '{}'] = process.argv.slice(2);
if (queue === undefined || queue.trim() === '') {
  fail(64, USAGE);
}

let payload;
try {
  payload = JSON.parse(payloadText);
} catch {
  fail(64, `payload is not JSON: ${payloadText}`);
}
if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
  fail(64, 'payload must be a JSON object');
}

const url =
  process.env['RPC_RABBITMQ_URL'] ??
  process.env['SALES_RABBITMQ_URL'] ??
  process.env['RABBITMQ_URL'];
if (url === undefined || url.trim() === '') {
  fail(64, 'set RPC_RABBITMQ_URL (or SALES_RABBITMQ_URL / RABBITMQ_URL)');
}

const timeoutMs = Number(process.env['RPC_TIMEOUT_MS'] ?? 20_000);
const correlationId = randomUUID();

let connection;
let channel;
let timer;

/** Close what we opened, then answer with the code the Job will show. */
async function finish(code, line) {
  if (timer !== undefined) clearTimeout(timer);
  if (line !== undefined) console.log(line);
  try {
    await channel?.close();
  } catch {
    // A channel killed by the broker never settles its close promise.
  }
  try {
    await connection?.close();
  } catch {
    // Same.
  }
  process.exit(code);
}

try {
  connection = await amqp.connect(url);
  channel = await connection.createChannel();
  channel.on('error', (error) => {
    void finish(2, `channel error: ${error.message}`);
  });
  connection.on('error', (error) => {
    void finish(2, `connection error: ${error.message}`);
  });

  await channel.consume(
    REPLY_QUEUE,
    (message) => {
      if (message === null) return;
      if (message.properties.correlationId !== correlationId) return;
      const text = message.content.toString();
      let reply;
      try {
        reply = JSON.parse(text);
      } catch {
        void finish(2, `reply is not JSON: ${text}`);
        return;
      }
      // The service's own words are the Job's log line; ok:false is exit 1.
      void finish(reply?.ok === false ? 1 : 0, text);
    },
    { noAck: true },
  );

  timer = setTimeout(() => {
    void finish(2, `no reply from ${queue} within ${timeoutMs}ms`);
  }, timeoutMs);
  timer.unref?.();

  const writable = channel.sendToQueue(
    queue,
    Buffer.from(JSON.stringify(payload)),
    {
      replyTo: REPLY_QUEUE,
      correlationId,
      contentType: 'application/json',
      persistent: false,
    },
  );
  if (!writable) {
    await new Promise((resolve) => channel.once('drain', resolve));
  }
} catch (error) {
  await finish(2, `cannot reach the broker: ${error.message}`);
}
