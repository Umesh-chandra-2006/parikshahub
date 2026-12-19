// A plain interface over the platform's public APIs: candidate, staff by
// role, the public QR check, and the reviewer's control room.
import { useEffect, useState, type ReactNode } from 'react';
import { api, download, saveSession, session, type Session } from './api';

const SERVICES = ['payments', 'allocation', 'admit-cards', 'scanning', 'scoring'];

function useLoad<T>(fn: () => Promise<T>, deps: unknown[] = []): [T | null, string, () => void] {
  const [data, setData] = useState<T | null>(null);
  const [err, setErr] = useState('');
  const [n, setN] = useState(0);
  useEffect(() => {
    fn().then((d) => (setData(d), setErr('')), (e) => setErr(String(e.message ?? e)));
  }, [n, ...deps]);
  return [data, err, () => setN((x) => x + 1)];
}

function Box({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <h2>{title}</h2>
      {children}
    </section>
  );
}

const Json = ({ v }: { v: unknown }) => <pre>{JSON.stringify(v, null, 2)}</pre>;
const Err = ({ e }: { e: string }) => (e ? <p className="bad">{e}</p> : null);

function Action({ label, run, done }: { label: string; run: () => Promise<unknown>; done?: () => void }) {
  const [out, setOut] = useState<unknown>(null);
  const [err, setErr] = useState('');
  return (
    <span>
      <button onClick={() => run().then((r) => (setOut(r), setErr(''), done?.()), (e) => setErr(e.message))}>{label}</button>
      <Err e={err} />
      {out !== null && <Json v={out} />}
    </span>
  );
}

// ---------------------------------------------------------------- public
function Login({ onLogin }: { onLogin: (s: Session) => void }) {
  const [u, setU] = useState('');
  const [p, setP] = useState('');
  const [err, setErr] = useState('');
  return (
    <Box title="Log in">
      <p className="muted">Candidates use their application number. Staff logins: controller, finance, scan-reviewer, subject-expert, helpdesk, department, reviewer.</p>
      <input placeholder="username or application no." value={u} onChange={(e) => setU(e.target.value)} />
      <input placeholder="password" type="password" value={p} onChange={(e) => setP(e.target.value)} />
      <button
        onClick={() =>
          api('applications', '/auth/login', { body: { username: u, password: p } }).then(
            (r) => onLogin({ token: r.token, role: r.role, username: u }),
            (e) => setErr(e.message),
          )
        }
      >
        Log in
      </button>
      <Err e={err} />
    </Box>
  );
}

function Apply() {
  const [f, setF] = useState({ name: '', dob: '2000-01-01', phone: '', prefs: '1,2,3', password: '', feeWaiver: false, needsGroundFloor: false, needsScribe: false });
  const set = (k: string, v: unknown) => setF({ ...f, [k]: v });
  return (
    <Box title="Apply">
      <input placeholder="name" value={f.name} onChange={(e) => set('name', e.target.value)} />
      <input type="date" value={f.dob} onChange={(e) => set('dob', e.target.value)} />
      <input placeholder="phone" value={f.phone} onChange={(e) => set('phone', e.target.value)} />
      <input placeholder="3 district IDs, e.g. 1,2,3" value={f.prefs} onChange={(e) => set('prefs', e.target.value)} />
      <input placeholder="password (8+)" type="password" value={f.password} onChange={(e) => set('password', e.target.value)} />
      <label><input type="checkbox" checked={f.feeWaiver} onChange={(e) => set('feeWaiver', e.target.checked)} /> fee waiver</label>
      <label><input type="checkbox" checked={f.needsGroundFloor} onChange={(e) => set('needsGroundFloor', e.target.checked)} /> ground floor</label>
      <label><input type="checkbox" checked={f.needsScribe} onChange={(e) => set('needsScribe', e.target.checked)} /> scribe</label>
      <div>
        <Action label="Submit application" run={() => api('applications', '/applications', { body: { ...f, prefs: f.prefs.split(',').map(Number) } })} />
      </div>
      <p className="muted">After submitting, log in with the application number shown.</p>
    </Box>
  );
}

function Verify({ token }: { token: string }) {
  const [r, err] = useLoad(() => api('admit-cards', `/verify/${encodeURIComponent(token)}`), [token]);
  return (
    <Box title="Admit card check">
      <Err e={err} />
      {r && <p className={r.valid ? 'ok' : 'bad'}>{r.valid ? 'VALID: this is the current admit card' : `INVALID: ${r.reason}`}</p>}
      {r && <Json v={r} />}
    </Box>
  );
}

// ---------------------------------------------------------------- candidate
function Candidate() {
  const [me, meErr] = useLoad(() => api('applications', '/candidates/me'));
  const [fee, feeErr, reloadFee] = useLoad(() => api('payments', '/fees/me'));
  const [card, cardErr, reloadCard] = useLoad(() => api('admit-cards', '/cards/me'));
  const [scores, scoreErr] = useLoad(() => api('scoring', '/scores/me'));
  const [photo, setPhoto] = useState<File | null>(null);
  return (
    <>
      <Box title="My application">
        <Err e={meErr} />
        {me && <p>{me.name}, {me.applicationNo}. Districts preferred: {me.pref1}, {me.pref2}, {me.pref3}. Photo version {me.photoVersion}.</p>}
        <input type="file" accept="image/png,image/jpeg" onChange={(e) => setPhoto(e.target.files?.[0] ?? null)} />
        {photo && <Action label="Upload photo" run={() => api('applications', '/candidates/me/photo', { method: 'PUT', raw: photo })} done={reloadCard} />}
      </Box>
      <Box title="Exam fee">
        <Err e={feeErr} />
        {fee && <p>Status: <b>{fee.status}</b> ({fee.amountPaise / 100} rupees{fee.method ? `, ${fee.method}` : ''})</p>}
        {fee?.status === 'pending' && <Action label="Pay" run={() => api('payments', '/fees/pay', { body: {} })} done={reloadFee} />}
        <p className="muted">Paying is safe to repeat: the same gateway order is always reused.</p>
      </Box>
      <Box title="Admit card">
        <Err e={cardErr} />
        {card && <p><b>{card.state}</b>: {card.message ?? `centre ${card.centreCode}, ${card.district}, shift ${card.shift + 1}, seat ${card.seatNo} (version ${card.cardVersion})`}</p>}
        {card?.state === 'ready' && <Action label="Download PDF" run={() => download('admit-cards', '/cards/me/pdf', 'admit-card.pdf')} />}
      </Box>
      <Box title="Results">
        <Err e={scoreErr} />
        {scores?.publications?.length === 0 && <p>{scores.message}</p>}
        {scores?.publications?.map((p: any) => (
          <div key={p.revision}>
            <h3>Revision {p.revision}: {p.kind} result ({p.reason})</h3>
            {p.result ? (
              <p>Raw {p.result.rawMarks}, normalised <b>{p.result.normalisedMarks}</b>, rank {p.result.rank}. Correct {p.result.correct}, wrong {p.result.wrong}, blank {p.result.blank}, dropped {p.result.dropped}.</p>
            ) : (
              <p>{p.note}</p>
            )}
            {p.changesFromPrevious && (
              <>
                <p>Change from the previous result: raw {p.changesFromPrevious.rawMarksChange >= 0 ? '+' : ''}{p.changesFromPrevious.rawMarksChange}, normalised {p.changesFromPrevious.normalisedChange >= 0 ? '+' : ''}{p.changesFromPrevious.normalisedChange}. {p.changesFromPrevious.why}.</p>
                <table>
                  <thead><tr><th>Question</th><th>Your answer</th><th>Old key</th><th>New key</th><th>Why</th><th>Marks</th></tr></thead>
                  <tbody>
                    {p.changesFromPrevious.questions.map((q: any) => (
                      <tr key={q.question}><td>{q.question}</td><td>{q.yourAnswer}</td><td>{q.oldKey}</td><td>{q.newKey}</td><td>{q.why}</td><td>{q.changeInMarks >= 0 ? '+' : ''}{q.changeInMarks}</td></tr>
                    ))}
                  </tbody>
                </table>
              </>
            )}
            {p.result && <p className="muted">Traced to sheet image {p.result.trace.imageSha256.slice(0, 12)}…, key version {p.result.trace.keyVersion}, normalisation version {p.result.trace.normalisationVersion}.</p>}
          </div>
        ))}
      </Box>
    </>
  );
}

// ---------------------------------------------------------------- staff
function Controller() {
  const [runs, , reloadRuns] = useLoad(() => api('allocation', '/admin/allocation/runs'));
  const [progress, , reloadProgress] = useLoad(() => api('admit-cards', '/admin/cards/progress'));
  const [status, , reloadStatus] = useLoad(() => api('scoring', '/admin/scoring/status'));
  const [pub, setPub] = useState({ kind: 'provisional', minutes: 30, reason: '' });
  return (
    <>
      <Box title="Allocation">
        <Action label="Run and publish allocation" run={() => api('allocation', '/admin/allocation/runs', { body: { mode: 'publish' } })} done={reloadRuns} />
        <Action label="Verify run (same data, same hash?)" run={() => api('allocation', '/admin/allocation/runs', { body: { mode: 'verify' } })} done={reloadRuns} />
        <table>
          <thead><tr><th>Requested</th><th>Mode</th><th>Status</th><th>Placed</th><th>Unplaced</th><th>Output hash</th><th>Matches</th></tr></thead>
          <tbody>{runs?.map((r: any) => <tr key={r.id}><td>{r.requestedAt}</td><td>{r.mode}</td><td>{r.status}</td><td>{r.placed}</td><td>{r.unplaced}</td><td>{r.outputHash?.slice(0, 12)}</td><td>{String(r.matches)}</td></tr>)}</tbody>
        </table>
      </Box>
      <Box title="Admit cards">
        <Action label="Release admit cards" run={() => api('admit-cards', '/admin/cards/release', { body: {} })} done={reloadProgress} />
        <button onClick={reloadProgress}>Refresh</button>
        {progress && <Json v={progress} />}
      </Box>
      <Box title="Scoring and publication">
        <button onClick={reloadStatus}>Refresh</button>
        {status && <Json v={{ perShift: status.perShift, latestNormalisation: status.latestNormalisation && { version: status.latestNormalisation.version, keyVersions: status.latestNormalisation.keyVersions, sheets: status.latestNormalisation.sheets }, current: status.latestNormalisationIsCurrent, publications: status.publications }} />}
        <select value={pub.kind} onChange={(e) => setPub({ ...pub, kind: e.target.value })}><option>provisional</option><option>final</option></select>
        <input type="number" value={pub.minutes} onChange={(e) => setPub({ ...pub, minutes: Number(e.target.value) })} /> minutes from now
        <input placeholder="reason" value={pub.reason} onChange={(e) => setPub({ ...pub, reason: e.target.value })} />
        <Action
          label="Schedule publication"
          run={async () => {
            const { nowMs } = await api('scoring', '/admin/clock');
            return api('scoring', '/admin/publications', { body: { kind: pub.kind, reason: pub.reason, announceAt: new Date(nowMs + pub.minutes * 60_000).toISOString() } });
          }}
          done={reloadStatus}
        />
      </Box>
    </>
  );
}

function SubjectExpert() {
  const [keys, , reload] = useLoad(() => api('scoring', '/keys'));
  const [k, setK] = useState({ shift: 0, kind: 'provisional', items: '', reason: '' });
  return (
    <Box title="Answer keys">
      <p className="muted">150 items separated by commas: a letter (A to D), several letters when more than one answer is correct (AC), or # to drop the question.</p>
      <select value={k.shift} onChange={(e) => setK({ ...k, shift: Number(e.target.value) })}><option value={0}>shift 1</option><option value={1}>shift 2</option><option value={2}>shift 3</option></select>
      <select value={k.kind} onChange={(e) => setK({ ...k, kind: e.target.value })}><option>provisional</option><option>final</option></select>
      <input placeholder="reason" value={k.reason} onChange={(e) => setK({ ...k, reason: e.target.value })} />
      <textarea rows={3} style={{ width: '100%' }} value={k.items} onChange={(e) => setK({ ...k, items: e.target.value })} />
      <Action label="Publish key version" run={() => api('scoring', '/admin/keys', { body: { ...k, items: k.items.split(',').map((s) => s.trim()) } })} done={reload} />
      <table>
        <thead><tr><th>Shift</th><th>Version</th><th>Kind</th><th>Reason</th><th>Published</th></tr></thead>
        <tbody>{keys?.map((x: any) => <tr key={`${x.shift}-${x.version}`}><td>{x.shift + 1}</td><td>{x.version}</td><td>{x.kind}</td><td>{x.reason}</td><td>{x.publishedAt}</td></tr>)}</tbody>
      </table>
    </Box>
  );
}

function ScanReviewer() {
  const [stats] = useLoad(() => api('scanning', '/admin/scanning/stats'));
  const [review] = useLoad(() => api('scanning', '/admin/sheets?status=needs_review&limit=50'));
  return (
    <>
      <Box title="Scanning">{stats && <Json v={stats} />}</Box>
      <Box title="Sheets waiting for a person">
        <table>
          <thead><tr><th>Sheet</th><th>Shift</th><th>Problem</th></tr></thead>
          <tbody>{review?.sheets?.map((s: any) => <tr key={s.id}><td>{s.id}</td><td>{s.shift + 1}</td><td>{s.problem}</td></tr>)}</tbody>
        </table>
      </Box>
    </>
  );
}

function Lookup({ title, run }: { title: string; run: (id: string) => Promise<unknown> }) {
  const [id, setId] = useState('');
  return (
    <Box title={title}>
      <input placeholder="candidate ID (UUID)" style={{ width: 340 }} value={id} onChange={(e) => setId(e.target.value)} />
      <Action label="Look up" run={() => run(id.trim())} />
    </Box>
  );
}

// ---------------------------------------------------------------- control room
function ControlRoom() {
  const [queues, qErr, reloadQ] = useLoad(() => api('control', '/queues'));
  const [alerts, , reloadA] = useLoad(() => api('control', '/alerts'));
  const [clock, , reloadC] = useLoad(() => api('scoring', '/admin/clock'));
  const [inv, setInv] = useState<Record<string, unknown>>({});
  const [crash, setCrash] = useState({ service: 'admit-cards', component: 'card-worker', afterJobs: 100 });
  useEffect(() => {
    const t = setInterval(() => (reloadQ(), reloadC()), 3000);
    return () => clearInterval(t);
  }, []);
  return (
    <>
      <Box title={`Platform clock: ${clock?.now ?? '…'}`}>
        <Action label="+1 hour" run={() => api('scoring', '/admin/clock/advance', { body: { ms: 3_600_000 } })} done={reloadC} />
        <Action label="+1 day" run={() => api('scoring', '/admin/clock/advance', { body: { ms: 86_400_000 } })} done={reloadC} />
      </Box>
      <Box title="Queues (refreshes every 3 s)">
        <Err e={qErr} />
        <table>
          <thead><tr><th>Queue</th><th>Waiting</th><th>In flight</th><th>Consumers</th></tr></thead>
          <tbody>
            {Array.isArray(queues) && queues.filter((q: any) => q.messages > 0 || !q.name.includes('.retry.')).map((q: any) => (
              <tr key={q.name}><td className={q.name.endsWith('.dlq') && q.messages > 0 ? 'bad' : ''}>{q.name}</td><td>{q.messages}</td><td>{q.messages_unacknowledged}</td><td>{q.consumers}</td></tr>
            ))}
          </tbody>
        </table>
      </Box>
      <Box title="Invariants">
        {SERVICES.map((s) => (
          <button key={s} onClick={() => api(s, '/admin/invariants').then((r) => setInv({ ...inv, [s]: r }), (e) => setInv({ ...inv, [s]: e.message }))}>{s}</button>
        ))}
        {Object.keys(inv).length > 0 && <Json v={inv} />}
      </Box>
      <Box title="Kill a worker (it SIGKILLs itself after N more jobs; Docker restarts it)">
        <select value={`${crash.service}/${crash.component}`} onChange={(e) => { const [service, component] = e.target.value.split('/'); setCrash({ ...crash, service, component }); }}>
          <option>admit-cards/card-worker</option><option>scanning/scan-worker</option><option>scoring/scoring-worker</option>
        </select>
        <input type="number" value={crash.afterJobs} onChange={(e) => setCrash({ ...crash, afterJobs: Number(e.target.value) })} />
        <Action label="Arm" run={() => api(crash.service, '/admin/faults/crash', { body: { component: crash.component, afterJobs: crash.afterJobs } })} />
      </Box>
      <Box title="Alerts">
        <button onClick={reloadA}>Refresh</button>
        <Json v={alerts} />
      </Box>
    </>
  );
}

// ---------------------------------------------------------------- shell
export function App() {
  const [s, setS] = useState<Session | null>(session());
  const path = window.location.pathname;
  const verify = /^\/verify\/(.+)$/.exec(path);
  const logout = () => (saveSession(null), setS(null));
  let body: ReactNode;
  if (verify) body = <Verify token={decodeURIComponent(verify[1])} />;
  else if (!s) body = (<><Login onLogin={(x) => (saveSession(x), setS(x))} /><Apply /></>);
  else if (s.role === 'candidate') body = <Candidate />;
  else if (s.role === 'controller') body = <Controller />;
  else if (s.role === 'subject_expert') body = <SubjectExpert />;
  else if (s.role === 'scan_reviewer') body = <ScanReviewer />;
  else if (s.role === 'finance') body = <Lookup title="Fee and ledger for a candidate" run={(id) => api('payments', `/admin/fees/${id}`)} />;
  else if (s.role === 'helpdesk')
    body = (
      <>
        <Lookup title="Candidate" run={(id) => api('applications', `/candidates/${id}`)} />
        <Lookup title="Where is their admit card?" run={(id) => api('admit-cards', `/admin/cards/${id}`)} />
      </>
    );
  else if (s.role === 'reviewer') body = (<><ControlRoom /><Controller /></>);
  else body = <Box title="Department"><p>Selection lists and signed notifications arrive with the results module (M7).</p></Box>;
  return (
    <>
      <header>
        <b>ParikshaHub</b>
        <a href="/">Home</a>
        {s && <span>{s.username} ({s.role})</span>}
        {s && <button onClick={logout}>Log out</button>}
      </header>
      <main>{body}</main>
    </>
  );
}
