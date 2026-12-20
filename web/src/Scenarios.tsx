// Scenario results: what one CI run recorded for each scenario, played back.
// Nothing runs here. Running a scenario resets the platform's data, so it is
// never done on the public site; the data comes from scripts/record-scenarios.mjs.
import { useEffect, useRef, useState } from 'react';
import runs from './scenario-runs.json';

type Scenario = (typeof runs.scenarios)[number];
type Check = { state: 'PASS' | 'FAIL' | 'N/A'; text: string; detail?: string; invariant?: number };

const CHECK = /^\s*(PASS|FAIL|N\/A)\s+(.*)$/;
const INVARIANT = /^\s*(PASS|FAIL|N\/A)\s+(\d+)\.\s+(.*)$/;

function split(text: string): { text: string; detail?: string } {
  const i = text.indexOf('  (');
  return i < 0 ? { text } : { text: text.slice(0, i), detail: text.slice(i + 3).replace(/\)\s*$/, '') };
}

function parse(s: Scenario) {
  const checks: Check[] = [];
  const invariants: Check[] = [];
  for (const l of s.lines) {
    const inv = INVARIANT.exec(l);
    if (inv) { invariants.push({ state: inv[1] as Check['state'], invariant: Number(inv[2]), ...split(inv[3]) }); continue; }
    const c = CHECK.exec(l);
    if (c && !/^scale /.test(c[2])) checks.push({ state: c[1] as Check['state'], ...split(c[2]) });
  }
  const head = s.lines.find((l) => /^=== Scenario \d+: (?!PASS|FAIL)/.test(l));
  const title = head ? head.replace(/^=== Scenario \d+:\s*/, '') : (s.step ?? `Scenario ${s.n}`).replace(/^Scenario \d+ \((.*)\)$/, '$1');
  return { checks, invariants, title };
}

const short = (s: Scenario) => (s.step ?? '').replace(/^Scenario \d+ \(/, '').replace(/^Random sequences \(/, '').replace(/\)$/, '');
const fmt = (n: number) => n.toLocaleString('en-IN');
const lineClass = (l: string) => (/^\s*PASS/.test(l) ? 't-pass' : /^\s*FAIL/.test(l) ? 't-fail' : /^\s*N\/A/.test(l) ? 't-na' : /^===/.test(l) ? 't-head' : '');

function Terminal({ s }: { s: Scenario }) {
  const [shown, setShown] = useState(0);
  const [playing, setPlaying] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => { setShown(0); setPlaying(false); }, [s.n]);
  useEffect(() => {
    if (!playing) return;
    if (shown >= s.lines.length) { setPlaying(false); return; }
    const t = setTimeout(() => setShown((x) => x + 1), 110);
    return () => clearTimeout(t);
  }, [playing, shown, s.lines.length]);
  useEffect(() => { box.current?.scrollTo({ top: box.current.scrollHeight }); }, [shown]);
  const command = `$ docker compose run --rm runner scenario ${s.n} --seed ${s.printed?.seed ?? 42}${s.printed ? ` --scale ${s.printed.scale}` : ''}`;
  return (
    <div className="terminal">
      <div className="terminal-bar">
        <span className="dots"><i /><i /><i /></span>
        <span>Recorded output · CI run {runs.runId}</span>
        <span className="spacer" />
        <button className="small" onClick={() => (shown >= s.lines.length ? setShown(0) : null, setPlaying(true))} disabled={playing}>
          {playing ? 'Playing…' : shown > 0 ? '↻ Replay recorded run' : '▶ Replay recorded run'}
        </button>
        <button className="small secondary" onClick={() => (setPlaying(false), setShown(s.lines.length))}>Show all</button>
      </div>
      <div className="terminal-body" ref={box}>
        <div className="t-cmd">{command}</div>
        {s.cut && shown > 0 && <div className="t-na">… earlier lines were cut by CI's 3,800-character annotation limit …</div>}
        {s.lines.slice(0, shown).map((l, i) => <div key={i} className={lineClass(l)}>{l}</div>)}
        {shown === 0 && <div className="t-na">Press "Replay recorded run" to play back what CI printed. Nothing runs on this site.</div>}
        {playing && <div className="t-cursor">▌</div>}
      </div>
    </div>
  );
}

function Detail({ s }: { s: Scenario }) {
  const { checks, invariants, title } = parse(s);
  const pass = checks.filter((c) => c.state === 'PASS').length;
  return (
    <section className="card">
      <div className="card-head">
        <div className="icon big-n">{s.n}</div>
        <div>
          <h2>{s.n === 19 ? 'Random sequences' : `Scenario ${s.n}`}: {title}</h2>
          {!s.step?.includes(title) && <p>{s.step}</p>}
        </div>
      </div>
      <div className="tiles">
        <div className="tile"><div className="label">Result</div><div className="value"><span className={`badge ${s.passed ? 'ok' : 'bad'}`}>{s.passed ? 'PASS' : 'FAIL'}</span></div></div>
        <div className="tile"><div className="label">Scale</div><div className="value">{s.printed ? fmt(s.printed.scale) : '–'}</div><div className="hint">{s.scale}</div></div>
        <div className="tile"><div className="label">Seed</div><div className="value">{s.printed?.seed ?? '–'}</div></div>
        <div className="tile"><div className="label">Time</div><div className="value">{s.printed ? `${fmt(s.printed.seconds)} s` : s.seconds ? `${s.seconds} s` : '–'}</div><div className="hint">{s.seconds ? `CI step ${fmt(s.seconds)} s` : ''}</div></div>
        <div className="tile"><div className="label">Checks passed</div><div className="value">{pass} of {checks.length}</div><div className="hint">{s.cut ? 'of the lines CI kept' : 'scenario-specific'}</div></div>
      </div>

      {invariants.length > 0 && (
        <>
          <h3 style={{ marginTop: 18 }}>The 10 invariants, checked after this scenario</h3>
          <div className="inv-grid">
            {invariants.map((c) => (
              <div key={c.invariant} className={`inv ${c.state === 'PASS' ? 'is-ok' : c.state === 'FAIL' ? 'is-bad' : 'is-na'}`} title={c.detail}>
                <b>{c.invariant}</b>
                <span>{c.text}</span>
                <em>{c.state}</em>
              </div>
            ))}
          </div>
          <p className="muted" style={{ fontSize: 12, margin: '6px 0 0' }}>N/A means the scenario has nothing for that invariant to check; it is never counted as a pass.</p>
        </>
      )}

      <h3 style={{ marginTop: 18 }}>What was checked</h3>
      <ul className="checklist">
        {checks.map((c, i) => (
          <li key={i} className={c.state === 'PASS' ? 'is-ok' : c.state === 'FAIL' ? 'is-bad' : 'is-na'}>
            <span className="mark">{c.state === 'PASS' ? '✓' : c.state === 'FAIL' ? '✕' : '–'}</span>
            <div>
              {c.text}
              {c.detail && <div className="detail">{c.detail}</div>}
            </div>
          </li>
        ))}
      </ul>
      {s.cut && <p className="note warn">CI keeps only the last 3,800 characters of each step's output, so the first checks of this scenario are not in the recording. The full log is on GitHub (needs a GitHub login).</p>}

      <h3 style={{ marginTop: 18 }}>Play back the run</h3>
      <Terminal s={s} />
      <p className="muted" style={{ fontSize: 13 }}>
        Proof: <a href={s.jobUrl} target="_blank" rel="noreferrer">GitHub Actions job “{s.job}”</a>, step “{s.step}”
        {s.startedAt && <>, started {new Date(s.startedAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })} IST</>}.
      </p>
    </section>
  );
}

export function Scenarios() {
  const pick = () => Number(window.location.hash.replace('#', '')) || runs.scenarios[0].n;
  const [n, setN] = useState(pick);
  useEffect(() => {
    const f = () => setN(pick());
    window.addEventListener('hashchange', f);
    return () => window.removeEventListener('hashchange', f);
  }, []);
  const s = runs.scenarios.find((x) => x.n === n) ?? runs.scenarios[0];
  const passed = runs.scenarios.filter((x) => x.passed).length;
  const all = runs.scenarios.map(parse);
  const checksPassed = all.reduce((t, p) => t + p.checks.filter((c) => c.state === 'PASS').length, 0);
  const invPass = all.reduce((t, p) => t + p.invariants.filter((c) => c.state === 'PASS').length, 0);
  const invNA = all.reduce((t, p) => t + p.invariants.filter((c) => c.state === 'N/A').length, 0);
  const fails = all.reduce((t, p) => t + p.checks.concat(p.invariants).filter((c) => c.state === 'FAIL').length, 0);
  return (
    <>
      <div className="page-head">
        <div>
          <h1>Scenario results</h1>
          <p>Every scenario of the brief (1 to 18) and random sequences (19), as one CI run recorded them</p>
        </div>
      </div>
      <div className="note info" style={{ marginBottom: 16 }}>
        <b>Recorded, not live.</b> These are the results GitHub Actions published for{' '}
        <a href={runs.runUrl} target="_blank" rel="noreferrer">run {runs.runId}</a> at commit <span className="mono">{runs.commit.slice(0, 7)}</span>
        {runs.tag && <> (tag <span className="mono">{runs.tag}</span>)</>}, each line exactly as the scenario runner printed it. Pressing a button here plays the recording back; nothing runs.
        A scenario resets the platform's data, so it is never run on this public site. To run one yourself: <code>docker compose run --rm runner scenario 4 --seed 42</code>.
      </div>

      <div className="tiles" style={{ marginBottom: 18 }}>
        <div className="tile big"><div className="label">Scenarios passed</div><div className="value">{passed} of {runs.scenarios.length}</div></div>
        <div className="tile big"><div className="label">Checks passed</div><div className="value">{fmt(checksPassed)}</div><div className="hint">in the recorded lines</div></div>
        <div className="tile big"><div className="label">Invariant checks</div><div className="value">{invPass} PASS</div><div className="hint">{invNA} N/A, never counted as a pass</div></div>
        <div className="tile big"><div className="label">Failures</div><div className="value" style={{ color: fails ? 'var(--bad)' : 'var(--ok)' }}>{fails}</div></div>
      </div>

      <div className="scen-layout">
        <nav className="scen-tabs">
          {runs.scenarios.map((x) => (
            <a key={x.n} href={`#${x.n}`} className={x.n === s.n ? 'active' : ''}>
              <span className="num">{x.n}</span>
              <span className="name">{short(x)}</span>
              <span className={`badge ${x.passed ? 'ok' : 'bad'}`}>{x.passed ? 'PASS' : 'FAIL'}</span>
            </a>
          ))}
        </nav>
        <Detail s={s} />
      </div>

      <h3 style={{ marginTop: 24 }}>Other checks in the same run</h3>
      <div className="grid">
        {runs.checks.map((c) => (
          <section className="card" key={c.label}>
            <div className="card-head">
              <div><h2>{c.step ?? c.label}</h2><p>{c.job}{c.seconds ? ` · ${c.seconds} s` : ''}</p></div>
              <div className="right"><span className={`badge ${c.passed ? 'ok' : 'bad'}`}>{c.passed ? 'PASS' : 'FAIL'}</span></div>
            </div>
            <div className="terminal-body small">{c.lines.map((l, i) => <div key={i}>{l}</div>)}</div>
          </section>
        ))}
      </div>
    </>
  );
}
