// Validation state for Pipeline Studio (PipelineValidation.jsx): settings, logins, and the run on screen.
// Runs belong to the server (backend/pipeline_validation.py, pipeline_runs.py); this hook only starts and watches them.
import { useCallback, useEffect, useRef, useState } from 'react';
import { apiEventSource, apiJson } from '../../utils/apiClient';
import {
  MAX_RETRIES, addLogs, applyEvent, failRunning, forgetRun, logLine, newRun, rememberRun, rememberedRun, retryDelay, runFromMeta,
} from './pipelineRuns';

export const EMPTY_SRC = { user: '', password: '', connection: '' };
export const EMPTY_TGT = { account: '', user: '', role: '', warehouse: '', private_key: '', private_key_password: '' };
const guessDb = (name = '') => (/maria|mysql|haq/i.test(name) ? 'haq' : /lift|mssql|sqlsvr|sql_?server/i.test(name) ? 'lift' : /rim/i.test(name) ? 'rimdocs' : 'insight7');
const DB_FOR_SOURCE = { MariaDB: 'haq', 'SQL Server': 'lift' };
const errText = (e, fallback) => e?.detail || e?.message || fallback;

function credsProblem(srcMode, src, tgtMode, tgt, cap, auto) {
  if (srcMode === 'custom' && (!src.user.trim() || !src.password)) return 'Enter the source username and password';
  if (tgtMode === 'custom') {
    const miss = ['account', 'user', 'role', 'warehouse'].filter((k) => !tgt[k].trim());
    if (miss.length) return `Enter the Snowflake ${miss.join(', ')}`;
    if (!/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(tgt.private_key)) return 'Paste the whole Snowflake private key (PEM, starting with -----BEGIN)';
  }
  const fromPipe = [srcMode === 'pipeline' && 'source', tgtMode === 'pipeline' && 'target'].filter(Boolean);
  if (fromPipe.length) {
    if (cap.status === 'loading' || cap.status === 'idle') return 'Reading the logins from the pipeline…';
    if (cap.status === 'error') return cap.error;
    const bad = fromPipe.find((sd) => !cap.data?.[sd]?.ok);
    if (bad) return `The pipeline's ${bad === 'source' ? 'source' : 'Snowflake'} login can't be used. Choose Config or My own for it`;
    if (!cap.confirmed && !auto) return "Check the pipeline's logins and tick 'These logins are right'";
  }
  return '';
}

export function useValidation({ canValidate, canHistory }) {
  const [setup, setSetup] = useState(null);
  const [setupErr, setSetupErr] = useState('');
  const [support, setSupport] = useState(null);   // {id: {ok, reason, source}}; null while checking
  const [supportErr, setSupportErr] = useState('');
  const [latest, setLatest] = useState(null);     // pipeline name -> {status, load_date}; null while loading
  const [latestErr, setLatestErr] = useState('');
  const [liveRuns, setLiveRuns] = useState([]);   // validations running right now, anyone's, on any server

  const [picked, setPicked] = useState(null);     // {id, name}
  const [db, setDb] = useState('insight7');
  const [writeOn, setWriteOn] = useState(false);  // "Write to Snowflake", off unless the user turns it on
  const [runMode, setRunMode] = useState('manual');   // auto: checks pass -> validates on its own; manual: user confirms
  const [srcMode, setSrcMode] = useState('config');   // config | pipeline | custom
  const [src, setSrc] = useState(EMPTY_SRC);
  const [tgtMode, setTgtMode] = useState('config');
  const [tgt, setTgt] = useState(EMPTY_TGT);
  const [targetRole, setTargetRole] = useState('');
  const [cap, setCap] = useState({ status: 'idle', data: null, error: '', confirmed: false, pipelineId: null });
  const capSeq = useRef(0);
  // what "Config" signs in with, per validation config: {db: {status: loading|ok|error, data, error}}
  const [cfgLogins, setCfgLogins] = useState({});
  // The run on screen. It runs on the server and this page only watches it (pipelineRuns.js), so closing the tab or an
  // expired session doesn't stop it, and coming back picks it up again.
  const [run, setRun] = useState(null);
  const es = useRef(null);          // the open event stream
  const follow = useRef({ id: null, seq: 0, tries: 0, timer: 0 });   // what to resume after a dropped connection
  const pickSeq = useRef(0);        // a newer pick / start wins over an older "what's running here?" answer

  const loadLatest = useCallback(() => {
    if (!canHistory) return;
    setLatestErr('');
    apiJson('/api/pipeline-validation/latest').then((r) => setLatest(r.pipelines || {}))
      .catch((e) => { setLatest((prev) => prev || {}); setLatestErr(errText(e, "Couldn't load the last results")); });
  }, [canHistory]);

  const load = useCallback(() => {
    if (!canValidate) return;
    setSetupErr('');
    apiJson('/api/pipeline-validation/setup').then(setSetup).catch((e) => setSetupErr(errText(e, "Couldn't load the validation settings")));
    // which pipelines can be validated; the list shows right away and the badges land when this does
    setSupport(null);
    setSupportErr('');
    apiJson('/api/pipeline-validation/support').then(setSupport)
      .catch((e) => { setSupport({}); setSupportErr(errText(e, "Couldn't check which pipelines can be validated")); });
  }, [canValidate]);

  // what's running now, for everyone: refreshed every 15 s, when the tab comes back, and when a run starts or ends
  const loadLive = useCallback(() => {
    if (!canValidate) return;
    apiJson('/api/pipeline-validation/runs?active=true').then((r) => setLiveRuns(r.runs || [])).catch(() => {});
  }, [canValidate]);

  useEffect(() => { load(); loadLatest(); }, [load, loadLatest]);
  useEffect(() => {
    if (!canValidate) return undefined;
    loadLive();
    const t = setInterval(() => { if (!document.hidden) loadLive(); }, 15_000);
    const onShow = () => { if (!document.hidden) loadLive(); };
    document.addEventListener('visibilitychange', onShow);
    return () => { clearInterval(t); document.removeEventListener('visibilitychange', onShow); };
  }, [canValidate, loadLive]);

  const closeStream = useCallback(() => {
    clearTimeout(follow.current.timer);
    es.current?.close();
    es.current = null;
  }, []);
  // leaving the page only stops the watching; the run carries on
  useEffect(() => () => closeStream(), [closeStream]);

  const running = !!run && !run.done;
  const dbInfo = setup?.databases?.find((d) => d.id === db);
  const blocked = !setup ? (setupErr || 'Loading…') : !setup.extractor?.ready ? setup.extractor.reason : dbInfo && !dbInfo.ready ? dbInfo.reason : '';
  const canWrite = !!dbInfo?.can_write;
  const wantWrite = writeOn && canWrite;   // switching to a config that can't write turns it off
  const usesPipeline = srcMode === 'pipeline' || tgtMode === 'pipeline';
  const canCapture = !!setup?.can_capture;
  const loginProblem = credsProblem(srcMode, src, tgtMode, tgt, cap, runMode === 'auto');

  // read the config's logins the first time a ready config is shown with "Config" on either side
  const wantCfg = canValidate && !!dbInfo?.ready && (srcMode === 'config' || tgtMode === 'config') && !cfgLogins[db];
  useEffect(() => {
    if (!wantCfg) return;
    setCfgLogins((m) => ({ ...m, [db]: { status: 'loading' } }));
    apiJson(`/api/pipeline-validation/config-logins?db=${encodeURIComponent(db)}`)
      .then((r) => setCfgLogins((m) => ({ ...m, [db]: { status: 'ok', data: r } })))
      .catch((e) => setCfgLogins((m) => ({ ...m, [db]: { status: 'error', error: errText(e, "Couldn't read the validation config") } })));
  }, [wantCfg, db]);
  const reloadCfgLogins = useCallback(() => setCfgLogins((m) => { const n = { ...m }; delete n[db]; return n; }), [db]);

  // read the pipeline's own logins when asked for; a newer pick or "Read again" wins over an older answer
  const readLogins = useCallback((pipe) => {
    const seq = ++capSeq.current;
    setCap({ status: 'loading', data: null, error: '', confirmed: false, pipelineId: pipe.id });
    setTargetRole('');
    apiJson('/api/pipeline-validation/capture', { method: 'POST', body: { pipeline_id: pipe.id } })
      .then((d) => { if (capSeq.current === seq) setCap({ status: 'ok', data: d, error: '', confirmed: false, pipelineId: pipe.id }); })
      .catch((e) => { if (capSeq.current === seq) setCap({ status: 'error', data: null, error: errText(e, "Couldn't read the pipeline's logins"), confirmed: false, pipelineId: pipe.id }); });
  }, []);
  useEffect(() => {
    if (picked && usesPipeline && cap.pipelineId !== picked.id) readLogins(picked);
  }, [picked, usesPipeline]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!canCapture && setup) { if (srcMode === 'pipeline') setSrcMode('config'); if (tgtMode === 'pipeline') setTgtMode('config'); }
  }, [canCapture, setup]); // eslint-disable-line react-hooks/exhaustive-deps

  // Watch a run's events (a POST that starts one, or a GET that follows one). A dropped connection resumes from the
  // last event seen; the run itself never depends on this connection.
  const listen = useCallback((path, opts) => {
    closeStream();
    const stream = apiEventSource(path, opts);
    es.current = stream;
    const mine = () => es.current === stream;
    const patch = (fn) => setRun((r) => (r && mine() ? fn(r) : r));
    // log lines arrive fast; paint them in batches so a chatty run doesn't re-render per line
    const buf = {};
    let timer = 0;
    const flush = () => {
      clearTimeout(timer); timer = 0;
      const batch = Object.fromEntries(Object.entries(buf).map(([k, v]) => [k, v.splice(0)]));
      patch((r) => addLogs(r, batch));
    };
    let ended = false;
    const lost = (e) => {
      if (!mine() || ended) return;
      ended = true;
      flush();
      const f = follow.current;
      const status = e?.status;
      const reason = e?.message || `Connection failed${status ? ` (${status})` : ''}`;
      if (!f.id) {   // refused before the run existed, nothing to resume
        patch((r) => ({ ...r, ...failRunning(r), done: true, errors: [...r.errors, reason] }));
        return;
      }
      if ([400, 401, 403, 404].includes(status) || f.tries >= MAX_RETRIES) {
        patch((r) => ({ ...r, reconnecting: false, detached: true }));
        return;
      }
      patch((r) => ({ ...r, reconnecting: true }));
      f.timer = setTimeout(() => {
        if (follow.current !== f || !f.id) return;
        listen(`/api/pipeline-validation/runs/${f.id}/stream?after=${f.seq}`);
      }, retryDelay(f.tries++));
    };
    stream.onmessage = (e) => {
      let ev;
      try { ev = JSON.parse(e.data); } catch { return; }
      if (ev.seq) follow.current.seq = Math.max(follow.current.seq, ev.seq);
      if (ev.type === 'busy') {   // someone is already validating this pipeline, so show theirs instead
        ended = true;
        stream.close();
        follow.current = { id: ev.run.id, seq: 0, tries: 0, timer: 0 };
        setRun(() => ({ ...runFromMeta(ev.run), notice: ev.message }));
        listen(`/api/pipeline-validation/runs/${ev.run.id}/stream`);
        return;
      }
      if (ev.type === 'run') {
        follow.current.id = ev.run.id;
        follow.current.tries = 0;
        if (ev.run.mine) rememberRun(ev.run.pipeline_id, ev.run.id);
        if (ev.run.status === 'running') loadLive();
        patch((r) => applyEvent(r, ev));
        return;
      }
      if (ev.type === 'log') {
        (buf[ev.step] = buf[ev.step] || []).push(logLine(ev));
        if (!timer) timer = setTimeout(flush, 200);
        return;
      }
      if (ev.type === 'done') {
        ended = true;
        flush();
        patch((r) => applyEvent(r, ev));
        stream.close();
        loadLive();
        return;
      }
      if (ev.type === 'write' && ev.written) setTimeout(loadLatest, 0);
      patch((r) => applyEvent(r, ev));
    };
    stream.onerror = lost;
    stream.onend = () => lost(null);
  }, [closeStream, loadLive, loadLatest]);

  // follow a run the server already has, from its first event
  const attach = useCallback((meta, extra = {}) => {
    follow.current = { id: meta.id, seq: 0, tries: 0, timer: 0 };
    setRun({ ...runFromMeta(meta), ...extra });
    listen(`/api/pipeline-validation/runs/${meta.id}/stream`);
  }, [listen]);
  const reconnect = () => {
    if (!run?.id) return;
    follow.current = { ...follow.current, id: run.id, tries: 0 };
    setRun((r) => r && { ...r, detached: false, reconnecting: true });
    listen(`/api/pipeline-validation/runs/${run.id}/stream?after=${follow.current.seq}`);
  };

  // The Validate tab opened on a pipeline. Show what's going on with it, a validation running now (anyone's),
  // else the last one you started here (so it's still there after a reload or an expired session).
  const pick = useCallback((p) => {
    if (!p || picked?.id === p.id) return;
    closeStream();
    follow.current = { id: null, seq: 0, tries: 0, timer: 0 };
    setRun(null);
    setPicked({ id: p.id, name: p.name });
    setDb(DB_FOR_SOURCE[support?.[p.id]?.source] || guessDb(p.name));
    if (!canValidate) return;
    const seq = ++pickSeq.current;
    apiJson(`/api/pipeline-validation/runs?pipeline_id=${encodeURIComponent(p.id)}&limit=5`)
      .then((r) => {
        if (pickSeq.current !== seq) return;
        const runs = r.runs || [];
        const now = runs.find((x) => x.status === 'running');
        const mineLast = rememberedRun(p.id);
        const back = !now && mineLast && runs.find((x) => x.id === mineLast && x.mine);
        if (now || back) attach(now || back);
      })
      .catch(() => {});   // nothing to pick up; the tab is still usable
  }, [picked?.id, support, canValidate, closeStream, attach]);

  // POST bodies: logins must never end up in a URL (proxy / server access logs)
  const buildBody = () => ({ pipeline_id: picked.id, db, write: wantWrite,
    ...(srcMode === 'custom' ? { source: { user: src.user.trim(), password: src.password, connection: src.connection.trim() } } : {}),
    ...(tgtMode === 'custom' ? { target: { ...tgt, account: tgt.account.trim(), user: tgt.user.trim(), role: tgt.role.trim(), warehouse: tgt.warehouse.trim() } } : {}),
    // the server reads these again from the exact pipeline version the user confirmed; no secret comes from here
    ...(usesPipeline && cap.data ? { captured: { commit_id: cap.data.commit_id, source: srcMode === 'pipeline', target: tgtMode === 'pipeline', target_role: targetRole.trim() } } : {}) });
  // a review holds for one pipeline + config + logins; "Write to Snowflake" may still change after it
  const reviewKey = (b) => JSON.stringify({ ...b, write: undefined });
  const curKey = picked && !loginProblem ? reviewKey(buildBody()) : null;

  // 1) extract the pipeline and show what would be compared (Straight through: and validate, in the same run)
  const start = () => {
    if (!picked || running || loginProblem || blocked) return;
    pickSeq.current++;
    const body = buildBody();
    const auto = runMode === 'auto';
    follow.current = { id: null, seq: 0, tries: 0, timer: 0 };
    setRun(newRun({ pipelineId: picked.id, pipelineName: picked.name, db, key: reviewKey(body), auto,
      write: auto && wantWrite ? 'pending' : null, writeTarget: auto && wantWrite ? dbInfo : null }));
    listen('/api/pipeline-validation/prepare', { method: 'POST', body: { ...body, write: auto && wantWrite, auto } });
  };
  // 2) the user checked it: validate that same extract
  const confirm = () => {
    if (!run?.token || running || loginProblem) return;
    const body = buildBody();
    if (reviewKey(body) !== run.key) return;
    pickSeq.current++;
    const token = run.token;
    follow.current = { id: null, seq: 0, tries: 0, timer: 0 };
    setRun((r) => ({ ...r, id: null, token: null, confirmed: true, done: false, seconds: null, status: 'running',
      validate: 'pending', write: wantWrite ? 'pending' : null, writeTarget: wantWrite ? dbInfo : null,
      result: null, writeInfo: null, errors: [] }));
    listen('/api/pipeline-validation/run', { method: 'POST', body: { ...body, token } });
  };
  // anyone may stop a run; the server stops it and every watcher sees it end
  const stopRun = useCallback(async (id, label, by) => {
    if (!id || !window.confirm(`Stop validating ${label || 'this pipeline'}${by ? ` (started by ${by})` : ''}? Nothing more will be compared or written to Snowflake.`)) return;
    setRun((r) => (r && r.id === id ? { ...r, stopping: true } : r));
    try {
      await apiJson(`/api/pipeline-validation/runs/${id}/stop`, { method: 'POST' });
      loadLive();
    } catch (e) {
      setRun((r) => (r && r.id === id ? { ...r, stopping: false, errors: [...r.errors, errText(e, "Couldn't stop it")] } : r));
    }
  }, [loadLive]);
  const stop = () => run?.id && stopRun(run.id, run.pipelineName || picked?.name, run.mine ? '' : run.startedBy);
  const cancel = () => {
    if (run?.pipelineId) forgetRun(run.pipelineId);
    closeStream();
    setRun(null);
  };

  // a waiting review: still valid? (re-checked every 30s so "expired" shows up on its own)
  const [now, setNow] = useState(Date.now());
  const awaiting = !!(run && run.done && run.token && !run.confirmed && run.mine);
  useEffect(() => {
    if (!awaiting) return undefined;
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, [awaiting]);
  const reviewExpired = awaiting && run.expiresAt && now > run.expiresAt;
  const reviewReopened = awaiting && !run.key;   // picked up after leaving the page, so the logins typed then are gone
  const reviewStale = awaiting && curKey !== run.key;
  const confirmBlocked = reviewExpired ? 'This review has expired. Extract & review again'
    : reviewReopened ? 'You left the page after this review. Extract & review again to confirm it'
      : reviewStale ? 'The pipeline, config or logins changed after this review. Extract & review again' : loginProblem;

  const reloadBoard = useCallback(() => { load(); loadLatest(); loadLive(); setCfgLogins({}); }, [load, loadLatest, loadLive]);
  return {
    canValidate, canHistory, setup, setupErr, support, supportErr, latest, latestErr, reload: load, reloadBoard, liveRuns,
    picked, pick, running, run, awaiting, confirmBlocked, blocked, loginProblem,
    db, setDb, dbInfo, canWrite, wantWrite, setWriteOn, runMode, setRunMode,
    srcMode, setSrcMode, src, setSrc, tgtMode, setTgtMode, tgt, setTgt, targetRole, setTargetRole,
    cap, setCap, readLogins, canCapture, cfgLogin: cfgLogins[db] || null, reloadCfgLogins, start, confirm, stop, stopRun, cancel, reconnect,
  };
}
