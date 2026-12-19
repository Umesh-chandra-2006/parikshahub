// Calls to the payment gateway. Both calls are safe to repeat: the gateway
// treats our merchant order ID as the idempotency key.
import { env, envInt } from '../../lib/config.js';
import { currentTrace } from '../../lib/trace.js';

export type GatewayStatus = {
  status: 'created' | 'paid' | 'failed' | 'not_found';
  gatewayOrderId?: string;
  paymentId?: string;
  amountPaise?: number;
};

const base = () => env('GATEWAY_URL');
const timeoutMs = () => envInt('GATEWAY_TIMEOUT_MS', 2000);

export async function createOrder(o: {
  merchantOrderId: string;
  customerRef: string;
  amountPaise: number;
}): Promise<{ gatewayOrderId: string }> {
  const r = await fetch(`${base()}/orders`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-trace-id': currentTrace().traceId },
    body: JSON.stringify(o),
    signal: AbortSignal.timeout(timeoutMs()),
  });
  if (!r.ok) throw new Error(`gateway create order: HTTP ${r.status}`);
  return (await r.json()) as { gatewayOrderId: string };
}

/** The status query: the gateway's own record of an order. */
export async function queryOrder(merchantOrderId: string): Promise<GatewayStatus> {
  const r = await fetch(`${base()}/orders/by-merchant/${encodeURIComponent(merchantOrderId)}`, {
    headers: { 'x-trace-id': currentTrace().traceId },
    signal: AbortSignal.timeout(timeoutMs()),
  });
  if (r.status === 404) return { status: 'not_found' };
  if (!r.ok) throw new Error(`gateway status query: HTTP ${r.status}`);
  return (await r.json()) as GatewayStatus;
}

/** A refund, asked with our refund reference as the idempotency key: safe to repeat. */
export async function refund(r: { refundId: string; paymentId: string; amountPaise: number; reason: string }): Promise<{ refundId: string }> {
  const res = await fetch(`${base()}/refunds`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-trace-id': currentTrace().traceId },
    body: JSON.stringify(r),
    signal: AbortSignal.timeout(timeoutMs()),
  });
  if (!res.ok) throw new Error(`gateway refund: HTTP ${res.status}`);
  return (await res.json()) as { refundId: string };
}
