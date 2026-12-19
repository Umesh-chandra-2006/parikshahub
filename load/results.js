// Scaled-down load test of result lookups (k6). Run after `runner seed-demo`:
//   docker run --rm --network host -v "$PWD/load:/load" -e PASSWORD=dev-only-demo grafana/k6 run /load/results.js
// It logs in as the demo candidate once, then sends a constant arrival rate of
// result lookups (80%) and QR checks (20%) straight to the results service (port 8087) for
// 60 seconds. The thresholds fail the run if lookups get slow or start failing.
import http from 'k6/http';
import { check } from 'k6';

const BASE = __ENV.RESULTS_URL || 'http://localhost:8087';
const LOGIN = __ENV.LOGIN_URL || 'http://localhost:8081/auth/login';
const RATE = Number(__ENV.RATE || 300);

export const options = {
  scenarios: {
    lookups: { executor: 'constant-arrival-rate', rate: RATE, timeUnit: '1s', duration: '60s', preAllocatedVUs: 50, maxVUs: 300 },
  },
  thresholds: {
    http_req_failed: ['rate<0.01'],
    'http_req_duration{kind:result}': ['p(95)<500'],
    'http_req_duration{kind:verify}': ['p(95)<500'],
  },
};

export function setup() {
  const r = http.post(LOGIN, JSON.stringify({ username: __ENV.USERNAME || 'SSRB260000001', password: __ENV.PASSWORD }), { headers: { 'content-type': 'application/json' } });
  const token = r.json('token');
  if (!token) throw new Error(`login failed: HTTP ${r.status}`);
  // The QR token is printed on the card PDF, not returned by an API, so the QR checks use tokens that are
  // not cards. The read model hashes and looks up every token the same way, valid or not.
  return { token };
}

export default function (data) {
  if (Math.random() < 0.8) {
    const r = http.get(`${BASE}/results/me`, { headers: { authorization: `Bearer ${data.token}` }, tags: { kind: 'result' } });
    check(r, { 'result 200': (x) => x.status === 200 });
  } else {
    const r = http.get(`${BASE}/verify/k6-${__VU}-${__ITER}`, { tags: { kind: 'verify' } });
    check(r, { 'verify 200': (x) => x.status === 200 });
  }
}
