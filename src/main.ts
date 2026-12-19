// One image, many components: the first argument picks which one runs.
//   node dist/main.js <component> [args...]
const components: Record<string, () => Promise<{ main: (args: string[]) => Promise<void> }>> = {
  applications: () => import('./services/applications/main.js'),
  payments: () => import('./services/payments/main.js'),
  'payment-reconciler': () => import('./workers/payment-reconciler.js'),
  allocation: () => import('./services/allocation/main.js'),
  'allocation-worker': () => import('./workers/allocation-worker.js'),
  'admit-cards': () => import('./services/admit-cards/main.js'),
  'card-worker': () => import('./workers/card-worker.js'),
  scanning: () => import('./services/scanning/main.js'),
  'scan-worker': () => import('./workers/scan-worker.js'),
  scoring: () => import('./services/scoring/main.js'),
  'scoring-worker': () => import('./workers/scoring-worker.js'),
  results: () => import('./services/results/main.js'),
  'results-projector': () => import('./workers/results-projector.js'),
  notifications: () => import('./services/notifications/main.js'),
  audit: () => import('./services/audit/main.js'),
  'sms-worker': () => import('./workers/notify-worker.js'),
  'whatsapp-worker': () => import('./workers/notify-worker.js'),
  'webhook-worker': () => import('./workers/notify-worker.js'),
  'sms-sim': () => import('./simulators/vendors.js'),
  'whatsapp-sim': () => import('./simulators/vendors.js'),
  'department-sim': () => import('./simulators/vendors.js'),
  'gateway-sim': () => import('./simulators/gateway.js'),
  'hub-sim': () => import('./simulators/hub.js'),
  web: () => import('./web/server.js'),
  runner: () => import('./runner/cli.js'),
};

const [name, ...args] = process.argv.slice(2);
const load = components[name ?? ''];
if (!load) {
  console.error(`usage: main.js <${Object.keys(components).join('|')}> [args]`);
  process.exit(64);
}
process.env.COMPONENT ??= name;
load()
  .then((m) => m.main(args))
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
