// One image, many components: the first argument picks which one runs.
//   node dist/main.js <component> [args...]
const components: Record<string, () => Promise<{ main: (args: string[]) => Promise<void> }>> = {
  applications: () => import('./services/applications/main.js'),
  payments: () => import('./services/payments/main.js'),
  'payment-reconciler': () => import('./workers/payment-reconciler.js'),
  allocation: () => import('./services/allocation/main.js'),
  'allocation-worker': () => import('./workers/allocation-worker.js'),
  'gateway-sim': () => import('./simulators/gateway.js'),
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
