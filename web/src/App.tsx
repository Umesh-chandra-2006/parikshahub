// The web front end over the platform's public APIs: candidate, staff by role,
// the public QR check, and the reviewer's control room. Every screen only
// calls the public APIs; the services enforce who may see what.
import { useEffect, useState, type ReactNode } from 'react';
import { api, download, saveSession, session, type Session } from './api';
import { Scenarios } from './Scenarios';

const SERVICES = ['payments', 'allocation', 'admit-cards', 'scanning', 'scoring'];

const ROLE_NAMES: Record<string, string> = {
  candidate: 'Candidate',
  controller: 'Controller of examinations',
  finance: 'Finance',
  scan_reviewer: 'Scan reviewer',
  subject_expert: 'Subject expert',
  helpdesk: 'Helpdesk',
  department: 'Department',
  reviewer: 'Reviewer',
};

function useLoad<T>(fn: () => Promise<T>, deps: unknown[] = []): [T | null, string, () => void] {
  const [data, setData] = useState<T | null>(null);
  const [err, setErr] = useState('');
  const [n, setN] = useState(0);
  useEffect(() => {
    fn().then((d) => (setData(d), setErr('')), (e) => setErr(String(e.message ?? e)));
  }, [n, ...deps]);
  return [data, err, () => setN((x) => x + 1)];
}

// ---------------------------------------------------------------- building blocks
function Card({ title, sub, icon, right, className, children }: { title: string; sub?: ReactNode; icon?: string; right?: ReactNode; className?: string; children?: ReactNode }) {
  return (
    <section className={`card ${className ?? ''}`}>
      <div className="card-head">
        {icon && <div className="icon">{icon}</div>}
        <div>
          <h2>{title}</h2>
          {sub && <p>{sub}</p>}
        </div>
        {right && <div className="right">{right}</div>}
      </div>
      {children}
    </section>
  );
}

function PageHead({ title, sub, right }: { title: string; sub?: string; right?: ReactNode }) {
  return (
    <div className="page-head">
      <div>
        <h1>{title}</h1>
        {sub && <p>{sub}</p>}
      </div>
      {right}
    </div>
  );
}

type Tone = 'ok' | 'warn' | 'bad' | 'info' | '';
const Badge = ({ tone = '', children }: { tone?: Tone; children: ReactNode }) => <span className={`badge ${tone}`}>{children}</span>;
const Err = ({ e }: { e: string }) => (e ? <p className="note bad">{e}</p> : null);
const Raw = ({ v, label = 'Raw response', open = false }: { v: unknown; label?: string; open?: boolean }) => (
  <details className="raw" open={open}>
    <summary>{label}</summary>
    <pre>{JSON.stringify(v, null, 2)}</pre>
  </details>
);

function Tile({ label, value, hint, big }: { label: string; value: ReactNode; hint?: ReactNode; big?: boolean }) {
  return (
    <div className={`tile ${big ? 'big' : ''}`}>
      <div className="label">{label}</div>
      <div className="value">{value}</div>
      {hint && <div className="hint">{hint}</div>}
    </div>
  );
}

const words = (k: string) => k.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]/g, ' ').toLowerCase();
const fmt = (v: unknown) => (typeof v === 'number' ? v.toLocaleString('en-IN') : typeof v === 'boolean' ? (v ? 'yes' : 'no') : v === null ? '–' : String(v));

/** Shows the plain fields of a response as tiles, and keeps the whole response one click away. */
function Facts({ v, raw = true }: { v: unknown; raw?: boolean }) {
  if (v === null || v === undefined) return null;
  if (typeof v !== 'object' || Array.isArray(v)) return <Raw v={v} label="Response" open />;
  const plain = Object.entries(v as Record<string, unknown>).filter(([, x]) => x === null || ['string', 'number', 'boolean'].includes(typeof x));
  const nested = Object.entries(v as Record<string, unknown>).filter(([, x]) => x !== null && typeof x === 'object');
  return (
    <>
      {plain.length > 0 && (
        <div className="tiles">
          {plain.map(([k, x]) => (
            <Tile key={k} label={words(k)} value={typeof x === 'string' && x.length > 24 ? <span className="mono">{x}</span> : fmt(x)} />
          ))}
        </div>
      )}
      {raw && (nested.length > 0 || plain.length === 0) && <Raw v={v} label={plain.length ? 'Details' : 'Response'} open={plain.length === 0} />}
    </>
  );
}

function Action({ label, run, done, kind }: { label: string; run: () => Promise<unknown>; done?: () => void; kind?: 'secondary' | 'danger' }) {
  const [out, setOut] = useState<unknown>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  return (
    <span className="action">
      <button
        className={kind ?? ''}
        disabled={busy}
        onClick={() => {
          setBusy(true);
          run().then(
            (r) => (setOut(r ?? { done: true }), setErr(''), setBusy(false), done?.()),
            (e) => (setErr(e.message), setBusy(false)),
          );
        }}
      >
        {busy ? 'Working…' : label}
      </button>
      <Err e={err} />
      {out !== null && (
        <div className="action-out">
          <Facts v={out} />
        </div>
      )}
    </span>
  );
}

function Table({ head, rows, empty = 'Nothing here yet.', tall }: { head: string[]; rows: ReactNode[][] | undefined | null; empty?: string; tall?: boolean }) {
  return (
    <div className={`table-wrap ${tall ? 'tall' : ''}`}>
      <table>
        <thead>
          <tr>{head.map((h) => <th key={h}>{h}</th>)}</tr>
        </thead>
        <tbody>
          {rows && rows.length > 0 ? (
            rows.map((r, i) => <tr key={i}>{r.map((c, j) => <td key={j}>{c}</td>)}</tr>)
          ) : (
            <tr><td colSpan={head.length} className="empty">{empty}</td></tr>
          )}
        </tbody>
      </table>
    </div>
  );
}

type StepState = 'done' | 'current' | 'todo';
function Steps({ steps }: { steps: { label: string; state: StepState }[] }) {
  return (
    <div className="steps">
      {steps.map((s, i) => (
        <div key={s.label} className={`step ${s.state}`}>
          <div className="dot">{s.state === 'done' ? '✓' : i + 1}</div>
          {s.label}
        </div>
      ))}
    </div>
  );
}

function Status({ icon, label, value }: { icon: string; label: string; value: ReactNode }) {
  return (
    <div className="status">
      <div className="icon">{icon}</div>
      <div>
        <div className="label">{label}</div>
        <div className="value">{value}</div>
      </div>
    </div>
  );
}

const feeTone = (s?: string): Tone => (!s ? '' : ['paid', 'challan', 'waived', 'waiver', 'settled'].includes(s) ? 'ok' : s === 'pending' ? 'warn' : s.includes('finance') || s === 'failed' ? 'bad' : 'info');
const signed = (n: number) => `${n >= 0 ? '+' : ''}${n}`;

/** The department ID a department login carries in its token (shown only; the service checks it). */
function tokenDepartment(token: string): string | null {
  try {
    const p = JSON.parse(atob(token.split('.')[0].replace(/-/g, '+').replace(/_/g, '/')));
    return p.departmentId ?? null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- public
function Landing({ onLogin }: { onLogin: (s: Session) => void }) {
  return (
    <>
      <div className="hero">
        <h1>Recruitment examination 2026</h1>
        <p>Apply, pay the fee, get your admit card, and see your result, all in one place. Each mark can be traced to your answer sheet, and the answer key and normalisation it used.</p>
        <div className="journey">
          <div><b>1. Apply</b><span>Pick three districts</span></div>
          <div><b>2. Pay the fee</b><span>Charged only once</span></div>
          <div><b>3. Admit card</b><span>QR code anyone can check</span></div>
          <div><b>4. Exam</b><span>OMR sheets scanned</span></div>
          <div><b>5. Result</b><span>Rank, marks and trace</span></div>
        </div>
      </div>
      <a className="callout" href="/scenarios">
        <div className="callout-mark">✓</div>
        <div>
          <b>All 19 scenarios passed in one recorded CI run</b>
          <span>Payments, 9 lakh allocation, admit cards with a killed worker, scanning, scoring, objections, notifications, corrections and more, with all 10 invariants after each one.</span>
        </div>
        <span className="callout-go">See the recorded results →</span>
      </a>
      <div className="grid-2">
        <Login onLogin={onLogin} />
        <Apply />
      </div>
    </>
  );
}

function Login({ onLogin }: { onLogin: (s: Session) => void }) {
  const [u, setU] = useState('');
  const [p, setP] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = () => {
    setBusy(true);
    api('applications', '/auth/login', { body: { username: u, password: p } }).then(
      (r) => onLogin({ token: r.token, role: r.role, username: u }),
      (e) => (setErr(e.message), setBusy(false)),
    );
  };
  return (
    <Card title="Log in" sub="Candidates and staff" icon="🔐">
      <form className="form" onSubmit={(e) => (e.preventDefault(), submit())}>
        <label className="field">Application number or staff username
          <input placeholder="e.g. SSRB260000001" value={u} onChange={(e) => setU(e.target.value)} autoComplete="username" />
        </label>
        <label className="field">Password
          <input placeholder="Password" type="password" value={p} onChange={(e) => setP(e.target.value)} autoComplete="current-password" />
        </label>
        <button type="submit" disabled={busy}>{busy ? 'Logging in…' : 'Log in'}</button>
        <Err e={err} />
      </form>
      <div className="note info" style={{ marginTop: 14 }}>
        <b>Trying the demo?</b> The demo candidate is <code>SSRB260000001</code>. Staff logins: <code>controller</code>, <code>finance</code>, <code>scan-reviewer</code>, <code>subject-expert</code>, <code>helpdesk</code>, <code>department</code>, <code>reviewer</code>. The password is in the README.
      </div>
    </Card>
  );
}

function Apply() {
  const [f, setF] = useState({ name: '', dob: '2000-01-01', phone: '', prefs: '1,2,3', password: '', feeWaiver: false, needsGroundFloor: false, needsScribe: false });
  const set = (k: string, v: unknown) => setF({ ...f, [k]: v });
  return (
    <Card title="New application" sub="After submitting, log in with the application number shown" icon="📝">
      <div className="form">
        <div className="form-2">
          <label className="field">Full name<input placeholder="Name as on your ID" value={f.name} onChange={(e) => set('name', e.target.value)} /></label>
          <label className="field">Date of birth<input type="date" value={f.dob} onChange={(e) => set('dob', e.target.value)} /></label>
          <label className="field">Mobile number<input placeholder="10 digits" value={f.phone} onChange={(e) => set('phone', e.target.value)} /></label>
          <label className="field">Preferred districts<input placeholder="3 district IDs, e.g. 1,2,3" value={f.prefs} onChange={(e) => set('prefs', e.target.value)} /></label>
        </div>
        <label className="field">Password<input placeholder="At least 8 characters" type="password" value={f.password} onChange={(e) => set('password', e.target.value)} autoComplete="new-password" /></label>
        <div className="checks">
          <label><input type="checkbox" checked={f.feeWaiver} onChange={(e) => set('feeWaiver', e.target.checked)} /> Fee waiver</label>
          <label><input type="checkbox" checked={f.needsGroundFloor} onChange={(e) => set('needsGroundFloor', e.target.checked)} /> Needs a ground-floor seat</label>
          <label><input type="checkbox" checked={f.needsScribe} onChange={(e) => set('needsScribe', e.target.checked)} /> Needs a scribe</label>
        </div>
        <div>
          <Action label="Submit application" run={() => api('applications', '/applications', { body: { ...f, prefs: f.prefs.split(',').map(Number) } })} />
        </div>
      </div>
    </Card>
  );
}

function Verify({ token }: { token: string }) {
  const [r, err] = useLoad(() => api('results', `/verify/${encodeURIComponent(token)}`), [token]);
  return (
    <>
      <PageHead title="Admit card check" sub="Scanned from the QR code on an admit card. Shows no name, photo or date of birth." />
      <Err e={err} />
      {!r && !err && <div className="note">Checking…</div>}
      {r && (
        <div className={`verdict ${r.valid ? 'ok' : 'bad'}`}>
          <div className="mark">{r.valid ? '✓' : '✕'}</div>
          <div>
            <h2>{r.valid ? 'Valid: this is the current admit card' : 'Invalid admit card'}</h2>
            <p>{r.valid ? `Application ${r.applicationNo}, centre ${r.centreCode}, shift ${r.shift + 1}, seat ${r.seatNo} (card version ${r.cardVersion})` : r.reason}</p>
          </div>
        </div>
      )}
      {r && <Raw v={r} />}
    </>
  );
}

// ---------------------------------------------------------------- candidate
function ResultCard({ p }: { p: any }) {
  const r = p.result;
  const total = r ? r.correct + r.wrong + r.blank + r.dropped : 0;
  const pct = (n: number) => `${total ? (100 * n) / total : 0}%`;
  return (
    <div className="result">
      <div className="result-head">
        <b>Revision {p.revision}</b>
        <Badge tone={p.kind === 'final' ? 'ok' : 'info'}>{p.kind} result</Badge>
        <span className="muted">{p.reason}</span>
      </div>
      {r ? (
        <>
          <div className="tiles">
            <Tile big label="Normalised marks" value={r.normalisedMarks} />
            <Tile big label="Rank" value={fmt(r.rank)} />
            <Tile label="Raw marks" value={r.rawMarks} hint={`Shift ${r.shift + 1}`} />
            <Tile label="Correct / wrong / blank" value={`${r.correct} / ${r.wrong} / ${r.blank}`} hint={r.dropped ? `${r.dropped} dropped` : undefined} />
          </div>
          <div className="answer-bar">
            <div className="c" style={{ width: pct(r.correct) }} />
            <div className="w" style={{ width: pct(r.wrong) }} />
            <div className="b" style={{ width: pct(r.blank) }} />
            <div className="d" style={{ width: pct(r.dropped) }} />
          </div>
          <div className="legend">
            <span><i style={{ background: '#22a55a' }} />Correct {r.correct}</span>
            <span><i style={{ background: '#e5484d' }} />Wrong {r.wrong}</span>
            <span><i style={{ background: '#b8c1cf' }} />Blank {r.blank}</span>
            {r.dropped > 0 && <span><i style={{ background: '#f59e0b' }} />Dropped {r.dropped}</span>}
          </div>
        </>
      ) : (
        <p className="note">{p.note}</p>
      )}
      {p.changesFromPrevious && (
        <>
          <p className="note warn" style={{ marginTop: 12 }}>
            Change from the previous result: raw {signed(p.changesFromPrevious.rawMarksChange)}, normalised {signed(p.changesFromPrevious.normalisedChange)}. {p.changesFromPrevious.why}.
          </p>
          <Table
            head={['Question', 'Your answer', 'Old key', 'New key', 'Why', 'Marks']}
            rows={p.changesFromPrevious.questions.map((q: any) => [q.question, q.yourAnswer, q.oldKey, q.newKey, q.why, signed(q.changeInMarks)])}
          />
        </>
      )}
      {r && (
        <div className="trace">
          Traced to sheet image {r.trace.imageSha256.slice(0, 16)}… · answer key version {r.trace.keyVersion} · normalisation version {r.trace.normalisationVersion}
        </div>
      )}
    </div>
  );
}

function Candidate() {
  const [me, meErr] = useLoad(() => api('applications', '/candidates/me'));
  const [fee, feeErr, reloadFee] = useLoad(() => api('payments', '/fees/me'));
  const [card, cardErr, reloadCard] = useLoad(() => api('admit-cards', '/cards/me'));
  const [scores, scoreErr] = useLoad(() => api('results', '/results/me'));
  const [sel] = useLoad(() => api('results', '/selections/me'));
  const [photo, setPhoto] = useState<File | null>(null);

  const feeDone = feeTone(fee?.status) === 'ok';
  const cardDone = card?.state === 'ready';
  const pubs: any[] = scores?.publications ?? [];
  const latest = pubs.length ? pubs[pubs.length - 1] : null;
  const hasResult = pubs.some((p) => p.result);
  const steps: { label: string; state: StepState }[] = [
    { label: 'Applied', state: me ? 'done' : 'current' },
    { label: 'Fee', state: feeDone ? 'done' : 'current' },
    { label: 'Admit card', state: cardDone ? 'done' : feeDone ? 'current' : 'todo' },
    { label: 'Result', state: hasResult ? 'done' : cardDone ? 'current' : 'todo' },
    { label: 'Selection', state: sel?.state === 'selected' ? 'done' : hasResult ? 'current' : 'todo' },
  ];
  const initials = (me?.name ?? '?').split(' ').map((w: string) => w[0]).slice(0, 2).join('').toUpperCase();

  return (
    <>
      <div className="welcome">
        <div className="avatar">{initials}</div>
        <div>
          <h1>{me ? `Welcome, ${me.name}` : 'Welcome'}</h1>
          <p>{me ? <>Application <b className="mono">{me.applicationNo}</b> · districts preferred {me.pref1}, {me.pref2}, {me.pref3}</> : 'Loading your application…'}</p>
        </div>
        <div className="spacer" />
        <div className="welcome-steps"><Steps steps={steps} /></div>
      </div>
      <Err e={meErr} />

      <div className="status-tiles">
        <Status icon="💳" label="Exam fee" value={fee ? <Badge tone={feeTone(fee.status)}>{fee.status}</Badge> : '…'} />
        <Status icon="🎫" label="Admit card" value={card ? <Badge tone={cardDone ? 'ok' : 'warn'}>{card.state}</Badge> : '…'} />
        <Status icon="📊" label="Latest result" value={latest?.result ? `${latest.result.normalisedMarks} marks · rank ${fmt(latest.result.rank)}` : 'Not published yet'} />
        <Status
          icon="🏛️"
          label="Selection"
          value={!sel ? '…' : sel.state === 'selected' ? <Badge tone="ok">Selected · {sel.departmentId}</Badge> : sel.state === 'withdrawn' ? <Badge tone="bad">Withdrawn</Badge> : <Badge>Not selected yet</Badge>}
        />
      </div>

      <div className="grid">
        <Card title="Admit card" icon="🎫" sub={card?.state === 'ready' ? 'Download it and carry it to the exam' : undefined}>
          <Err e={cardErr} />
          {card && card.state === 'ready' ? (
            <>
              <div className="tiles">
                <Tile label="Centre" value={card.centreCode} hint={card.district} />
                <Tile label="Shift" value={card.shift + 1} />
                <Tile label="Seat" value={card.seatNo} />
                <Tile label="Card version" value={card.cardVersion} />
              </div>
              <div style={{ marginTop: 14 }}>
                <Action label="Download admit card (PDF)" run={() => download('admit-cards', '/cards/me/pdf', 'admit-card.pdf')} />
              </div>
            </>
          ) : (
            card && <p className="note warn"><b>{card.state}</b>{card.message ? `: ${card.message}` : ''}</p>
          )}
        </Card>

        <Card title="Exam fee" icon="💳" sub="Paying is safe to repeat: the same gateway order is always reused">
          <Err e={feeErr} />
          {fee && (
            <div className="tiles">
              <Tile label="Status" value={<Badge tone={feeTone(fee.status)}>{fee.status}</Badge>} />
              <Tile label="Amount" value={`₹${(fee.amountPaise / 100).toLocaleString('en-IN')}`} />
              {fee.method && <Tile label="Method" value={fee.method} />}
            </div>
          )}
          {fee?.status === 'pending' && <div style={{ marginTop: 14 }}><Action label="Pay the fee" run={() => api('payments', '/fees/pay', { body: {} })} done={reloadFee} /></div>}
        </Card>

        <Card title="My photo" icon="🖼️" sub={me ? `Photo version ${me.photoVersion}. A new photo reissues your admit card.` : undefined}>
          <div className="row">
            <input type="file" accept="image/png,image/jpeg" onChange={(e) => setPhoto(e.target.files?.[0] ?? null)} />
          </div>
          {photo && <div style={{ marginTop: 10 }}><Action label="Upload photo" run={() => api('applications', '/candidates/me/photo', { method: 'PUT', raw: photo })} done={reloadCard} /></div>}
        </Card>

        <Card title="Results" icon="📊" className="span-all" sub="Nobody sees a result before its announced minute; every correction is a numbered revision with a reason">
          <Err e={scoreErr} />
          {scores?.publications?.length === 0 && <p className="note">{scores.message}</p>}
          {pubs.slice().reverse().map((p: any) => <ResultCard key={p.revision} p={p} />)}
        </Card>

        {sel && sel.state !== 'not_selected' && (
          <Card title="Selection" icon="🏛️" className="span-all">
            {sel.state === 'selected' ? (
              <p className="note ok">You are selected by department <b>{sel.departmentId}</b> at rank {sel.rank} (result revision {sel.revision}).</p>
            ) : (
              <p className="note bad">{sel.message} {sel.reason ? `Reason: ${sel.reason}.` : ''}</p>
            )}
          </Card>
        )}

      </div>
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
    <div className="grid cols-2">
      <Card title="Centre allocation" icon="🗺️" className="span-all" sub="The same data always gives the same output hash" right={<button className="secondary small" onClick={reloadRuns}>Refresh</button>}>
        <div className="row">
          <Action label="Run and publish allocation" run={() => api('allocation', '/admin/allocation/runs', { body: { mode: 'publish' } })} done={reloadRuns} />
          <Action kind="secondary" label="Verify run (same data, same hash?)" run={() => api('allocation', '/admin/allocation/runs', { body: { mode: 'verify' } })} done={reloadRuns} />
        </div>
        <Table
          head={['Requested', 'Mode', 'Status', 'Placed', 'Unplaced', 'Output hash', 'Matches']}
          empty="No allocation run yet."
          rows={runs?.map((r: any) => [
            r.requestedAt, r.mode, <Badge tone={r.status === 'published' || r.status === 'done' ? 'ok' : 'info'}>{r.status}</Badge>, fmt(r.placed), fmt(r.unplaced),
            <span className="mono">{r.outputHash?.slice(0, 12)}</span>,
            r.matches === null || r.matches === undefined ? '–' : <Badge tone={r.matches ? 'ok' : 'bad'}>{String(r.matches)}</Badge>,
          ])}
        />
      </Card>
      <Card title="Admit cards" icon="🎫" right={<button className="secondary small" onClick={reloadProgress}>Refresh</button>}>
        <Action label="Release admit cards" run={() => api('admit-cards', '/admin/cards/release', { body: {} })} done={reloadProgress} />
        <div style={{ marginTop: 12 }}>{progress && <Facts v={progress} />}</div>
      </Card>
      <Card title="Scoring and publication" icon="📣" right={<button className="secondary small" onClick={reloadStatus}>Refresh</button>}>
        {status && (
          <>
            <div className="tiles">
              <Tile label="Latest normalisation" value={status.latestNormalisation ? `v${status.latestNormalisation.version}` : '–'} hint={status.latestNormalisation ? `${fmt(status.latestNormalisation.sheets)} sheets` : undefined} />
              <Tile label="Is current" value={<Badge tone={status.latestNormalisationIsCurrent ? 'ok' : 'warn'}>{fmt(status.latestNormalisationIsCurrent)}</Badge>} />
              <Tile label="Publications" value={Array.isArray(status.publications) ? status.publications.length : '–'} />
            </div>
            <Raw v={{ perShift: status.perShift, latestNormalisation: status.latestNormalisation && { version: status.latestNormalisation.version, keyVersions: status.latestNormalisation.keyVersions, sheets: status.latestNormalisation.sheets }, current: status.latestNormalisationIsCurrent, publications: status.publications }} label="Per shift and publications" />
          </>
        )}
        <h3 style={{ marginTop: 16 }}>Schedule a publication</h3>
        <div className="row">
          <select value={pub.kind} onChange={(e) => setPub({ ...pub, kind: e.target.value })}><option>provisional</option><option>final</option></select>
          <input type="number" value={pub.minutes} onChange={(e) => setPub({ ...pub, minutes: Number(e.target.value) })} title="minutes from now" />
          <span className="muted">minutes from now</span>
        </div>
        <div className="row" style={{ marginTop: 8 }}>
          <input placeholder="Reason (shown to candidates)" value={pub.reason} onChange={(e) => setPub({ ...pub, reason: e.target.value })} />
        </div>
        <div style={{ marginTop: 10 }}>
          <Action
            label="Schedule publication"
            run={async () => {
              const { nowMs } = await api('scoring', '/admin/clock');
              return api('scoring', '/admin/publications', { body: { kind: pub.kind, reason: pub.reason, announceAt: new Date(nowMs + pub.minutes * 60_000).toISOString() } });
            }}
            done={reloadStatus}
          />
        </div>
      </Card>
    </div>
  );
}

function SubjectExpert() {
  const [keys, , reload] = useLoad(() => api('scoring', '/keys'));
  const [k, setK] = useState({ shift: 0, kind: 'provisional', items: '', reason: '' });
  return (
    <div className="grid cols-2">
      <Card title="Publish an answer key version" icon="🔑" sub="150 items separated by commas: a letter (A to D), several letters when more than one answer is correct (AC), or # to drop the question">
        <div className="form">
          <div className="row">
            <select value={k.shift} onChange={(e) => setK({ ...k, shift: Number(e.target.value) })}><option value={0}>Shift 1</option><option value={1}>Shift 2</option><option value={2}>Shift 3</option></select>
            <select value={k.kind} onChange={(e) => setK({ ...k, kind: e.target.value })}><option>provisional</option><option>final</option></select>
          </div>
          <input placeholder="Reason for this version" value={k.reason} onChange={(e) => setK({ ...k, reason: e.target.value })} />
          <textarea rows={4} placeholder="A,B,C,D,AC,#,…" value={k.items} onChange={(e) => setK({ ...k, items: e.target.value })} />
          <div>
            <Action label="Publish key version" run={() => api('scoring', '/admin/keys', { body: { ...k, items: k.items.split(',').map((s) => s.trim()) } })} done={reload} />
          </div>
        </div>
      </Card>
      <Card title="Key versions" icon="📚" sub="Keys are versioned data; every mark names the version it used">
        <Table
          head={['Shift', 'Version', 'Kind', 'Reason', 'Published']}
          empty="No key published yet."
          rows={keys?.map((x: any) => [x.shift + 1, `v${x.version}`, <Badge tone={x.kind === 'final' ? 'ok' : 'info'}>{x.kind}</Badge>, x.reason, x.publishedAt])}
        />
      </Card>
    </div>
  );
}

function ScanReviewer() {
  const [stats] = useLoad(() => api('scanning', '/admin/scanning/stats'));
  const [review] = useLoad(() => api('scanning', '/admin/sheets?status=needs_review&limit=50'));
  return (
    <div className="grid">
      <Card title="Scanning" icon="🖨️" className="span-all">{stats && <Facts v={stats} />}</Card>
      <Card title="Sheets waiting for a person" icon="👀" className="span-all" sub="Up to 50 shown">
        <Table
          head={['Sheet', 'Shift', 'Problem']}
          empty="No sheet is waiting for review."
          rows={review?.sheets?.map((s: any) => [<span className="mono">{s.id}</span>, s.shift + 1, <Badge tone="warn">{s.problem}</Badge>])}
        />
      </Card>
    </div>
  );
}

function Lookup({ title, icon, run }: { title: string; icon: string; run: (id: string) => Promise<unknown> }) {
  const [id, setId] = useState('');
  return (
    <Card title={title} icon={icon} sub="Look up by candidate ID (UUID)">
      <div className="row">
        <input placeholder="Candidate ID (UUID)" value={id} onChange={(e) => setId(e.target.value)} className="mono" />
      </div>
      <div style={{ marginTop: 10 }}>
        <Action label="Look up" run={() => run(id.trim())} />
      </div>
    </Card>
  );
}

function Department({ token }: { token: string }) {
  const dept = tokenDepartment(token);
  const [sel, err, reload] = useLoad(() => (dept ? api('results', `/departments/${encodeURIComponent(dept)}/selections`) : Promise.reject(new Error('This login names no department'))), [dept]);
  return (
    <div className="grid">
      <Card title={`Selection list${dept ? ` · ${dept}` : ''}`} icon="🏛️" className="span-all" sub="Your department's current selection, from the latest result revision past its announced minute" right={<button className="secondary small" onClick={reload}>Refresh</button>}>
        <Err e={err} />
        {sel && (
          <>
            <div className="tiles">
              <Tile label="Result revision" value={sel.revision ?? '–'} />
              <Tile label="Selected" value={fmt(sel.selected?.length ?? 0)} />
              {sel.reason && <Tile label="Reason" value={<span style={{ fontSize: 14 }}>{sel.reason}</span>} />}
            </div>
            <Table
              head={['Rank', 'Application number']}
              empty="No selection has been published for this department yet."
              rows={sel.selected?.map((s: any) => [s.rank, <span className="mono">{s.applicationNo}</span>])}
            />
          </>
        )}
        <p className="note" style={{ marginTop: 12 }}>Changes are also sent to your department's webhook, signed, oldest first, at the announced minute.</p>
      </Card>
    </div>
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
  const qs: any[] = Array.isArray(queues) ? queues : [];
  const shown = qs.filter((q) => q.messages > 0 || !q.name.includes('.retry.'));
  const waiting = qs.reduce((n, q) => n + (q.messages ?? 0), 0);
  const inFlight = qs.reduce((n, q) => n + (q.messages_unacknowledged ?? 0), 0);
  const dead = qs.filter((q) => q.name.endsWith('.dlq')).reduce((n, q) => n + (q.messages ?? 0), 0);
  const alertList: any[] = Array.isArray(alerts) ? alerts : [];
  return (
    <div className="grid cols-2">
      <Card title="Platform clock" icon="🕒" sub="Business logic reads this clock, never the system time">
        <div className="tiles"><Tile big label="Now" value={<span style={{ fontSize: 18 }}>{clock?.now ?? '…'}</span>} /></div>
        <div className="row" style={{ marginTop: 12 }}>
          <Action kind="secondary" label="+1 hour" run={() => api('scoring', '/admin/clock/advance', { body: { ms: 3_600_000 } })} done={reloadC} />
          <Action kind="secondary" label="+1 day" run={() => api('scoring', '/admin/clock/advance', { body: { ms: 86_400_000 } })} done={reloadC} />
        </div>
      </Card>
      <Card title="Queue health" icon="📨" sub="Refreshes every 3 s">
        <div className="tiles">
          <Tile label="Waiting" value={fmt(waiting)} />
          <Tile label="In flight" value={fmt(inFlight)} />
          <Tile label="Dead letters" value={<span className={dead > 0 ? 'bad' : 'ok'}>{fmt(dead)}</span>} />
          <Tile label="Queues" value={qs.length} />
        </div>
      </Card>
      <Card title="Queues" icon="📋" className="span-all">
        <Err e={qErr} />
        <Table
          tall
          head={['Queue', 'Waiting', 'In flight', 'Consumers']}
          empty="No queue reported."
          rows={shown.map((q) => [<span className={`mono ${q.name.endsWith('.dlq') && q.messages > 0 ? 'bad' : ''}`}>{q.name}</span>, fmt(q.messages), fmt(q.messages_unacknowledged), fmt(q.consumers)])}
        />
      </Card>
      <Card title="Invariants" icon="✅" sub="Ask a service to check its invariants now">
        <div className="row">
          {SERVICES.map((s) => (
            <button key={s} className="secondary small" onClick={() => api(s, '/admin/invariants').then((r) => setInv({ ...inv, [s]: r }), (e) => setInv({ ...inv, [s]: e.message }))}>{s}</button>
          ))}
        </div>
        {Object.keys(inv).length > 0 && <Raw v={inv} label="Invariant results" open />}
      </Card>
      <Card title="Kill a worker" icon="💥" sub="It SIGKILLs itself after N more jobs; Docker restarts it">
        <div className="row">
          <select value={`${crash.service}/${crash.component}`} onChange={(e) => { const [service, component] = e.target.value.split('/'); setCrash({ ...crash, service, component }); }}>
            <option>admit-cards/card-worker</option><option>scanning/scan-worker</option><option>scoring/scoring-worker</option>
          </select>
          <input type="number" value={crash.afterJobs} onChange={(e) => setCrash({ ...crash, afterJobs: Number(e.target.value) })} title="after N jobs" />
        </div>
        <div style={{ marginTop: 10 }}>
          <Action kind="danger" label="Arm" run={() => api(crash.service, '/admin/faults/crash', { body: { component: crash.component, afterJobs: crash.afterJobs } })} />
        </div>
      </Card>
      <Card title={`Alerts${alertList.length ? ` (${alertList.length})` : ''}`} icon="🚨" className="span-all" right={<button className="secondary small" onClick={reloadA}>Refresh</button>}>
        {alertList.length === 0 ? <p className="note ok">No alerts.</p> : <Raw v={alerts} label="Latest 100 alerts" open />}
      </Card>
    </div>
  );
}

// ---------------------------------------------------------------- shell
const PAGE: Record<string, { title: string; sub: string }> = {
  controller: { title: 'Controller dashboard', sub: 'Allocation, admit cards, scoring and result publication' },
  subject_expert: { title: 'Answer keys', sub: 'Publish and review answer key versions per shift' },
  scan_reviewer: { title: 'Scanning', sub: 'Uploaded sheets and the ones waiting for a person' },
  finance: { title: 'Finance', sub: 'Fees, refunds and the ledger, per candidate' },
  helpdesk: { title: 'Helpdesk', sub: 'Answer a candidate’s questions about their application and admit card' },
  department: { title: 'Department', sub: 'Candidates selected for your department' },
  reviewer: { title: 'Control room', sub: 'Clock, queues, invariants, faults and alerts, then the controller’s tools' },
};

export function App() {
  const [s, setS] = useState<Session | null>(session());
  const path = window.location.pathname;
  const verify = /^\/verify\/(.+)$/.exec(path);
  const logout = () => (saveSession(null), setS(null));
  let body: ReactNode;
  const scenarios = path === '/scenarios';
  if (verify) body = <Verify token={decodeURIComponent(verify[1])} />;
  else if (scenarios) body = <Scenarios />;
  else if (!s) body = <Landing onLogin={(x) => (saveSession(x), setS(x))} />;
  else if (s.role === 'candidate') body = <Candidate />;
  else if (s.role === 'controller') body = <Controller />;
  else if (s.role === 'subject_expert') body = <SubjectExpert />;
  else if (s.role === 'scan_reviewer') body = <ScanReviewer />;
  else if (s.role === 'finance') body = <div className="grid"><Lookup title="Fee and ledger for a candidate" icon="💳" run={(id) => api('payments', `/admin/fees/${id}`)} /></div>;
  else if (s.role === 'helpdesk')
    body = (
      <div className="grid">
        <Lookup title="Candidate" icon="🧑" run={(id) => api('applications', `/candidates/${id}`)} />
        <Lookup title="Where is their admit card?" icon="🎫" run={(id) => api('admit-cards', `/admin/cards/${id}`)} />
      </div>
    );
  else if (s.role === 'reviewer') body = (<><ControlRoom /><div style={{ height: 26 }} /><PageHead title="Controller tools" /><Controller /></>);
  else if (s.role === 'department') body = <Department token={s.token} />;
  else body = <Card title="Signed in"><p className="note">No screen is set up for this role.</p></Card>;
  const page = s && !verify && !scenarios ? PAGE[s.role] : undefined;
  return (
    <>
      <header className="top">
        <div className="top-inner">
          <a className="logo" href="/">PH</a>
          <a className="brand" href="/">
            <b>ParikshaHub</b>
            <small>Recruitment examination portal</small>
          </a>
          <div className="spacer" />
          <nav className="topnav">
            <a href="/" className={!scenarios && !verify ? 'active' : ''}>{s ? 'My dashboard' : 'Home'}</a>
            <a href="/scenarios" className={scenarios ? 'active' : ''}>Scenario results</a>
          </nav>
          {s && (
            <div className="who">
              <span className="chip">{ROLE_NAMES[s.role] ?? s.role}</span>
              <span className="user">{s.username}</span>
              <button className="small" onClick={logout}>Log out</button>
            </div>
          )}
        </div>
      </header>
      <main>
        {page && <PageHead title={page.title} sub={page.sub} />}
        {body}
      </main>
      <footer className="foot">ParikshaHub · every mark traces to its answer sheet, answer key version and normalisation version · results appear only at the announced minute</footer>
    </>
  );
}
