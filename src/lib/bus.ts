// RabbitMQ: one topic exchange for events. Each consumer has its own durable
// queue, three back-off retry queues, and a dead-letter queue that raises an alert.
import amqp, { type Channel, type ChannelModel, type ConfirmChannel, type ConsumeMessage } from 'amqplib';
import { EnvelopeSchema, type Envelope } from './envelope.js';
import { log } from './log.js';
import { withTrace } from './trace.js';
import { raiseAlert } from './alerts.js';
import { busy } from './ops.js';
import { NewerVersionError } from './event-versions.js';

export const EXCHANGE = 'events';
const RETRY_TIERS_MS = [1_000, 5_000, 30_000];
const MAX_DEFERRALS = 720; // 5 s each: an hour

export type Bus = { conn: ChannelModel; pub: ConfirmChannel };

export async function connectBus(url: string): Promise<Bus> {
  for (let i = 0; ; i++) {
    try {
      const conn = await amqp.connect(url);
      // If the broker connection drops, exit: Docker restarts us with a clean state.
      conn.on('close', () => {
        log.error('broker connection closed, exiting');
        process.exit(1);
      });
      const pub = await conn.createConfirmChannel();
      await pub.assertExchange(EXCHANGE, 'topic', { durable: true });
      return { conn, pub };
    } catch (e) {
      if (i > 60) throw e;
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}

/** Publishes and waits for the broker to confirm it has the message. */
export async function publish(bus: Bus, env: Envelope): Promise<void> {
  bus.pub.publish(EXCHANGE, env.type, Buffer.from(JSON.stringify(env)), {
    persistent: true,
    messageId: env.eventId,
    contentType: 'application/json',
    headers: { traceId: env.traceId, version: env.version },
  });
  await bus.pub.waitForConfirms();
}

export type ConsumeOptions = {
  queue: string;
  bindings: string[];
  prefetch: number;
  handler: (env: Envelope) => Promise<void>;
  maxAttempts?: number;
};

async function assertConsumerTopology(ch: Channel, queue: string, bindings: string[]): Promise<void> {
  await ch.assertExchange(EXCHANGE, 'topic', { durable: true });
  await ch.assertQueue(queue, { durable: true });
  for (const key of bindings) await ch.bindQueue(queue, EXCHANGE, key);
  for (const ms of RETRY_TIERS_MS) {
    await ch.assertQueue(`${queue}.retry.${ms}`, {
      durable: true,
      arguments: { 'x-message-ttl': ms, 'x-dead-letter-exchange': '', 'x-dead-letter-routing-key': queue },
    });
  }
  await ch.assertQueue(`${queue}.dlq`, { durable: true });
}

export async function consume(bus: Bus, opts: ConsumeOptions): Promise<void> {
  const ch = await bus.conn.createChannel();
  await assertConsumerTopology(ch, opts.queue, opts.bindings);
  // Back-pressure: at most `prefetch` unacknowledged messages per consumer.
  await ch.prefetch(opts.prefetch);
  const maxAttempts = opts.maxAttempts ?? RETRY_TIERS_MS.length + 1;

  await ch.consume(opts.queue, async (msg: ConsumeMessage | null) => {
    if (!msg) return;
    await busy(1).catch(() => {});
    try {
      await handle(msg);
    } finally {
      await busy(-1).catch(() => {});
    }
  });

  async function handle(msg: ConsumeMessage): Promise<void> {
    const attempts = Number(msg.properties.headers?.['x-attempts'] ?? 1);
    let env: Envelope;
    try {
      env = EnvelopeSchema.parse(JSON.parse(msg.content.toString())) as Envelope;
    } catch (e) {
      // A message we cannot even read never gets better: straight to the dead-letter queue.
      ch.sendToQueue(`${opts.queue}.dlq`, msg.content, { persistent: true, headers: { error: String(e) } });
      ch.ack(msg);
      await raiseAlert('poison-message', { queue: opts.queue, error: String(e) });
      return;
    }
    try {
      await withTrace({ traceId: env.traceId, causationId: env.eventId }, () => opts.handler(env));
      ch.ack(msg);
    } catch (e) {
      const err = e instanceof Error ? e.message : String(e);
      if (e instanceof NewerVersionError) {
        // Not a failure: this consumer is older than the message. It waits in the retry queue for an
        // upgraded consumer, without using up attempts; after an hour of waiting, a person is told.
        const deferred = Number(msg.properties.headers?.['x-deferred'] ?? 0) + 1;
        if (deferred <= MAX_DEFERRALS) {
          ch.sendToQueue(`${opts.queue}.retry.${RETRY_TIERS_MS[1]}`, msg.content, {
            persistent: true,
            messageId: msg.properties.messageId,
            headers: { ...msg.properties.headers, 'x-deferred': deferred, 'x-last-error': err },
          });
          if (deferred === 1) log.warn('message newer than this consumer: deferred to an upgraded consumer', { queue: opts.queue, type: env.type, version: env.version });
        } else {
          ch.sendToQueue(`${opts.queue}.dlq`, msg.content, { persistent: true, headers: { ...msg.properties.headers, 'x-last-error': err } });
          await raiseAlert('dead-letter', { queue: opts.queue, type: env.type, eventId: env.eventId, err: `no consumer understood it for an hour: ${err}` });
        }
        ch.ack(msg);
        return;
      }
      if (attempts < maxAttempts) {
        const tier = RETRY_TIERS_MS[Math.min(attempts - 1, RETRY_TIERS_MS.length - 1)];
        ch.sendToQueue(`${opts.queue}.retry.${tier}`, msg.content, {
          persistent: true,
          messageId: msg.properties.messageId,
          headers: { ...msg.properties.headers, 'x-attempts': attempts + 1, 'x-last-error': err },
        });
        log.warn('handler failed, will retry', { queue: opts.queue, type: env.type, attempts, err });
      } else {
        ch.sendToQueue(`${opts.queue}.dlq`, msg.content, {
          persistent: true,
          headers: { ...msg.properties.headers, 'x-last-error': err },
        });
        await raiseAlert('dead-letter', { queue: opts.queue, type: env.type, eventId: env.eventId, err });
      }
      ch.ack(msg);
    }
  }
}

/** Queue depths for the control room and for "wait until settled" in the runner. */
export async function queueDepth(bus: Bus, queue: string): Promise<{ messages: number; consumers: number }> {
  const ch = await bus.conn.createChannel();
  try {
    const q = await ch.checkQueue(queue);
    return { messages: q.messageCount, consumers: q.consumerCount };
  } finally {
    await ch.close().catch(() => {});
  }
}
