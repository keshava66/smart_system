import React, { Suspense, useState, useMemo, useEffect, useCallback, useRef } from 'react';
import { useSearchParams, useLocation, Navigate } from 'react-router-dom';
import { useRBAC } from '../context/RBACContext';
import { lazyPage } from '../utils/lazyPage';
import LoadingSpinner from './components/LoadingSpinner';
import { NARROW, useMediaQuery } from '../hooks/useMediaQuery';
import { usePerfTier } from '../utils/perfTier';

// J&J Custom Icons
import alertTriangleIcon from "/icons/JJ_Icon_Alert_RGB.svg";
import shieldCheckIcon from "/icons/JJ_Icon_Safety.svg";
import { apiFetch, apiJson } from '../utils/apiClient';
import { BreadcrumbSlot } from '../components/Breadcrumbs';
import DQEWelcome from './components/DQEWelcome';

// Each suite is its own download, fetched the first time it's needed (or ahead of
// time from the picker), so opening one suite doesn't pay for the other four.
const ITChecksView = lazyPage(() => import('./ITChecksView'));
const BusinessDefinedChecks = lazyPage(() => import('./BusinessDefinedChecks'));
const DataValidation = lazyPage(() => import('./DataValidation'));
const IndCtaDataQuality = lazyPage(() => import('./IndCtaDataQuality'));
const SafetyDQ = lazyPage(() => import('./SafetyDQ'));
const SUITE_PAGES = {
  IT_Checks: ITChecksView,
  Data_Validation: DataValidation,
  Business_defined_checks: BusinessDefinedChecks,
  IND_CTA_DQ: IndCtaDataQuality,
  Safety_DQ: SafetyDQ,
};
const preloadSuite = (check) => SUITE_PAGES[check]?.preload();

const SuiteLoading = () => (
  <div role="status" aria-label="Loading check suite" className="flex items-center justify-center h-full min-h-[50vh] bg-jj-gray-01">
    <LoadingSpinner />
  </div>
);

const SUITE_TITLES = {
  IT_Checks: 'IT Checks',
  Data_Validation: 'Data Validation',
  Business_defined_checks: 'Business Defined Checks',
  IND_CTA_DQ: 'IND/CTA Data Quality',
  Safety_DQ: 'Safety',
};

// ─── Icon Wrapper ─────────────────────────────────────────────────────────────
const Icon = ({ src, alt, className = "w-6 h-6", color }) => {
  const getColorFilter = (colorClass) => {
    if (!colorClass) return {};
    const c = color || colorClass;
    if (c.includes('jj-green-03') || c.includes('text-green'))
      return { filter: 'brightness(0) saturate(100%) invert(37%) sepia(87%) saturate(1158%) hue-rotate(71deg) brightness(91%) contrast(93%)' };
    if (c.includes('jj-maroon-05') || c.includes('text-red'))
      return { filter: 'brightness(0) saturate(100%) invert(13%) sepia(97%) saturate(6477%) hue-rotate(359deg) brightness(91%) contrast(99%)' };
    if (c.includes('jj-orange-03'))
      return { filter: 'brightness(0) saturate(100%) invert(48%) sepia(97%) saturate(2446%) hue-rotate(347deg) brightness(102%) contrast(105%)' };
    if (c.includes('jj-blue-03'))
      return { filter: 'brightness(0) saturate(100%) invert(37%) sepia(93%) saturate(1535%) hue-rotate(189deg) brightness(91%) contrast(101%)' };
    if (c.includes('jj-blue-05'))
      return { filter: 'brightness(0) saturate(100%) invert(20%) sepia(93%) saturate(1535%) hue-rotate(200deg) brightness(91%) contrast(101%)' };
    if (c.includes('jj-red'))
      return { filter: 'brightness(0) saturate(100%) invert(17%) sepia(100%) saturate(7426%) hue-rotate(3deg) brightness(92%) contrast(118%)' };
    if (c.includes('jj-gray-08'))
      return { filter: 'brightness(0) saturate(100%) invert(15%) sepia(7%) saturate(806%) hue-rotate(346deg) brightness(95%) contrast(89%)' };
    if (c.includes('jj-gray-06'))
      return { filter: 'brightness(0) saturate(100%) invert(50%) sepia(6%) saturate(656%) hue-rotate(346deg) brightness(92%) contrast(88%)' };
    if (c.includes('jj-gray-05'))
      return { filter: 'brightness(0) saturate(100%) invert(65%) sepia(6%) saturate(556%) hue-rotate(346deg) brightness(92%) contrast(88%)' };
    if (c.includes('jj-gray-04'))
      return { filter: 'brightness(0) saturate(100%) invert(82%) sepia(6%) saturate(356%) hue-rotate(346deg) brightness(92%) contrast(88%)' };
    if (c.includes('white') || c.includes('invert'))
      return { filter: 'brightness(0) invert(1)' };
    return {};
  };
  return (
    <img src={src} alt={alt} className={className} style={getColorFilter(className)} />
  );
};

// ─── Error Boundary ───────────────────────────────────────────────────────────
// Keyed per suite by the caller, so switching suites clears a crash.
class ErrorBoundary extends React.Component {
  constructor(props) { super(props); this.state = { hasError: false }; }
  static getDerivedStateFromError() { return { hasError: true }; }
  componentDidCatch(error, info) { console.error(`DQEngine ${this.props.suite || ''} error:`, error, info?.componentStack); }
  render() {
    if (!this.state.hasError) return this.props.children;
    const { suite, onBack } = this.props;
    return (
      <div className="h-full min-h-[60vh] flex items-center justify-center bg-jj-gray-01 p-4 sm:p-6">
        <div role="alert" className="bg-white rounded-xl shadow-xl p-6 sm:p-8 max-w-lg w-full border-t-4 border-jj-red">
          <div className="flex items-start gap-4 mb-6">
            <div className="w-12 h-12 bg-red-50 rounded-lg flex items-center justify-center flex-shrink-0">
              <Icon src={alertTriangleIcon} alt="" className="w-7 h-7 text-jj-maroon-05" />
            </div>
            <div className="min-w-0">
              <h2 className="font-johnson-display text-xl text-jj-gray-08 mb-1" style={{ lineHeight: '110%' }}>Something went wrong</h2>
              <p className="font-johnson-text text-sm text-jj-gray-06">
                {suite ? `${suite} hit an unexpected error.` : 'The Data Quality Engine hit an unexpected error.'} Reloading usually fixes it.
              </p>
            </div>
          </div>
          <div className="flex flex-col-reverse sm:flex-row gap-3">
            {onBack && (
              <button type="button" onClick={onBack}
                className="flex-1 py-3 rounded-lg font-johnson-text font-bold text-sm border border-jj-gray-03 text-jj-gray-08 bg-white hover:bg-jj-gray-01 transition-colors duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-jj-red focus-visible:ring-offset-2">
                Back to check types
              </button>
            )}
            <button type="button" onClick={() => window.location.reload()}
              className="flex-1 py-3 rounded-lg font-johnson-text font-bold text-sm bg-jj-red text-white hover:bg-jj-maroon-05 transition-colors duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-jj-red focus-visible:ring-offset-2">
              Reload page
            </button>
          </div>
        </div>
      </div>
    );
  }
}

// Shown when the person can open the engine but none of its suites.
const NoSuites = () => (
  <div className="h-full min-h-[60vh] flex items-center justify-center bg-jj-gray-01 p-4 sm:p-6">
    <div className="bg-white rounded-xl shadow-xl p-6 sm:p-8 max-w-lg w-full border-t-4 border-jj-gray-04 text-center">
      <div className="mx-auto w-12 h-12 bg-jj-gray-01 rounded-lg flex items-center justify-center mb-4">
        <Icon src={shieldCheckIcon} alt="" className="w-7 h-7 text-jj-gray-06" />
      </div>
      <h1 className="font-johnson-display text-xl text-jj-gray-08 mb-2" style={{ lineHeight: '110%' }}>No check suites available</h1>
      <p className="font-johnson-text text-sm text-jj-gray-06">
        Your role can open the Data Quality Engine but none of its suites. Ask a SmartHub administrator for access to the checks you need.
      </p>
    </div>
  </div>
);

// Polls the backend /health route so the welcome badge shows real status.
// 'checking' until the first answer, then 'online' | 'degraded' | 'offline'.
const HEALTH_POLL_MS = 60_000;
// Only polls while the picker (which shows the badge) is on screen.
const useEngineHealth = (enabled) => {
  const [status, setStatus] = useState('checking');
  useEffect(() => {
    if (!enabled) return undefined;
    let alive = true;
    let timer;
    const check = async () => {
      try {
        const res = await apiFetch('/health');
        const body = res.ok ? await res.json().catch(() => ({})) : null;
        if (!alive) return;
        if (!body) setStatus('offline');
        else setStatus(body.database && body.database.ok === false ? 'degraded' : 'online');
      } catch {
        if (alive) setStatus('offline');
      }
    };
    const schedule = () => {
      clearTimeout(timer);
      if (document.visibilityState === 'visible') timer = setTimeout(async () => { await check(); schedule(); }, HEALTH_POLL_MS);
    };
    const onVisible = () => { if (document.visibilityState === 'visible') { check(); schedule(); } };
    check();
    schedule();
    document.addEventListener('visibilitychange', onVisible);
    return () => { alive = false; clearTimeout(timer); document.removeEventListener('visibilitychange', onVisible); };
  }, [enabled]);
  return status;
};

const ENGINE_STATUS = {
  checking: { label: 'Checking engine',  color: '#a39992', pulse: false },
  online:   { label: 'Engine online',    color: '#328714', pulse: true },
  degraded: { label: 'Database degraded', color: '#c97a00', pulse: true },
  offline:  { label: 'Engine offline',   color: '#eb1700', pulse: false },
};

const EngineBadge = ({ status }) => (
  <div className="inline-flex items-center" style={{ gap: 8, padding: '7px 14px', borderRadius: 999, background: '#f7f5f2', border: '1px solid #e8e6e3' }}>
    <span className="relative block flex-none rounded-full" style={{ width: 7, height: 7, background: status.color }}>
      {status.pulse && (
        <span className="dqe-pulse absolute inset-0 block rounded-full" style={{ background: status.color }} />
      )}
    </span>
    <span role="status" aria-live="polite" className="font-johnson-text font-bold uppercase whitespace-nowrap" style={{ fontSize: '10.5px', letterSpacing: '.08em', color: '#6e6259' }}>
      {status.label}
    </span>
  </div>
);

// What the IT Checks page says when its results can't be loaded.
function reportErrorText(err) {
  if (err?.status === 404) return "The selected runs aren't saved anymore.";
  if (err?.status === 401 || err?.status === 403) return "You don't have access to IT Checks results.";
  // fetch rejects with a TypeError when the server can't be reached at all
  if (err instanceof TypeError) return "Can't reach the server. Check your connection, then try again.";
  return err?.detail || err?.message || "Couldn't load results. Try again in a moment.";
}

const VALID_CHECKS = ['IT_Checks', 'Data_Validation', 'Business_defined_checks', 'IND_CTA_DQ', 'Safety_DQ'];

// ═══════════════════════════════════════════════════════════════════════════════
// Main Component
// ═══════════════════════════════════════════════════════════════════════════════
function DataQualityEngine() {
  const { hasPermission } = useRBAC();
  const narrow = useMediaQuery(NARROW);
  const [searchParams, setSearchParams] = useSearchParams();
  const picked = useLocation().state?.picked === true;
  // The URL is the only record of which suite is open. Back, Forward, Switch check,
  // a refresh or a pasted link all land on the same screen because nothing else decides it.
  const rawCheck = searchParams.get('check') ?? '';
  const activeCheck = VALID_CHECKS.includes(rawCheck) ? rawCheck : '';
  const engineStatus = ENGINE_STATUS[useEngineHealth(!activeCheck)];
  const runsKey = searchParams.getAll('run').join('|');
  const [reportData, setReportData] = useState(null);
  const [reportKey, setReportKey] = useState(null); // the runs reportData is for ('' = all)
  const [isLoading, setIsLoading] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [availableRuns, setAvailableRuns] = useState([]);
  const [runsMerged,    setRunsMerged]    = useState(null);
  const [newestDate, setNewestDate]   = useState(null);
  const [oldestDate, setOldestDate]   = useState(null);
  const [runsLoading, setRunsLoading] = useState(false);

  // Stops async callbacks writing state after the page is gone.
  const isMountedRef = useRef(true);
  useEffect(() => {
    isMountedRef.current = true;
    return () => { isMountedRef.current = false; };
  }, []);

  // ── Derive which check types this user can access ──
  const availableCheckTypes = useMemo(() => [
    hasPermission('viewITChecks')       && 'IT_Checks',
    hasPermission('viewDataValidation') && 'Data_Validation',
    hasPermission('viewBusinessChecks') && 'Business_defined_checks',
    hasPermission('viewIndCtaQuality')     && 'IND_CTA_DQ',
    hasPermission('viewSafetyDQ')          && 'Safety_DQ',
  ].filter(Boolean), [hasPermission]);
  const canViewIT = availableCheckTypes.includes('IT_Checks');
  const canSwitch = availableCheckTypes.length > 1;
  // Effects key on this string, not the array, so they only re-run when access really changes.
  const suitesKey = availableCheckTypes.join(',');
  const welcomeSuites = useMemo(
    () => (suitesKey ? suitesKey.split(',') : []).map((id) => ({ id, name: SUITE_TITLES[id] })),
    [suitesKey],
  );


  // On the picker, download the suites in the background so opening one is instant: one at a
  // time, each when the page is idle, so compiling a big suite never lands as one long stall.
  // Not without a GPU: there the CPU is busy drawing the picker, which fetches a suite once its
  // opening fade covers the page instead
  const perfTier = usePerfTier();
  useEffect(() => {
    if (activeCheck || perfTier !== 'full') return undefined;
    const queue = suitesKey.split(',');
    const idle = window.requestIdleCallback ?? ((fn) => setTimeout(fn, 300));
    const cancelIdle = window.cancelIdleCallback ?? clearTimeout;
    let id = 0, stopped = false;
    const next = () => {
      if (stopped || !queue.length) return;
      Promise.resolve(preloadSuite(queue.shift())).catch(() => {}).finally(() => { if (!stopped) id = idle(next, { timeout: 4000 }); });
    };
    id = idle(next, { timeout: 4000 });
    return () => { stopped = true; cancelIdle(id); };
  }, [activeCheck, suitesKey, perfTier]);

  // Only the newest load may write state. Bumping this also cancels a load
  // that is still running when the user leaves IT Checks.
  const loadSeq = useRef(0);
  // Which runs the IT Checks data on screen (or in flight) belongs to; null = nothing loaded.
  const loadedKeyRef = useRef(null);
  const availableRunsRef = useRef(availableRuns);
  availableRunsRef.current = availableRuns;

  // Opening a suite or going back to the picker is just a URL change (a new history entry).
  // picked: the picker's wipe is still on screen, so the suite fades in out of it
  const openCheckType = useCallback((t) => setSearchParams({ check: t }, { state: { picked: true } }), [setSearchParams]);
  const resetState = useCallback(() => setSearchParams({}), [setSearchParams]);

  // Which runs the report on screen belongs to (null = none). A failed load for
  // other runs must not leave this one up under a URL that names different runs.
  const shownKeyRef = useRef(null);

  // Loads IT Checks results. loadDates: null = all runs, string[] = those runs.
  // refreshRuns: fetch the run list too even when picked runs are loading.
  const loadReport = useCallback(async (loadDates = null, refreshRuns = false) => {
    const dates = Array.isArray(loadDates) ? loadDates : loadDates ? [loadDates] : [];
    const key = dates.join('|');
    loadedKeyRef.current = key;
    const seq = ++loadSeq.current;
    const stale = () => seq !== loadSeq.current || !isMountedRef.current;
    setIsLoading(true); setLoadError('');
    // The run list and the report don't depend on each other, so fetch both at once.
    // The run list is best-effort: if it fails the report still shows, without the picker.
    if (!dates.length || refreshRuns || !availableRunsRef.current.length) {
      setRunsLoading(true);
      apiJson('/dq/validation_report_dates')
        .then((d) => { if (!stale()) setAvailableRuns(Array.isArray(d?.runs) ? d.runs : []); })
        .catch((err) => { if (!stale()) console.error('IT Checks run list:', err); })
        .finally(() => { if (!stale()) setRunsLoading(false); });
    }
    const query = dates.length === 1 ? `?load_date=${encodeURIComponent(dates[0])}`
      : dates.length > 1 ? `?load_dates=${encodeURIComponent(dates.join(','))}` : '';
    try {
      let payload;
      try {
        payload = await apiJson(`/dq/validation_report${query}`);
      } catch (err) {
        // 404 for all runs = nothing saved yet (fresh install, every run trimmed): an empty page, not an error
        if (err?.status === 404 && !dates.length) payload = { report_data: { pipeline_results: [] }, runs_merged: 0 };
        else throw err;
      }
      if (stale()) return;
      if (!Array.isArray(payload?.report_data?.pipeline_results)) throw new Error('The server sent results this page can\'t read.');
      shownKeyRef.current = key;
      setReportKey(key);
      setReportData(payload.report_data);
      setRunsMerged(payload.runs_merged ?? 1);
      setNewestDate(payload.newest_date || null);
      setOldestDate(payload.oldest_date || null);
    } catch (err) {
      if (stale() || err?.redirecting) return; // signing in again: the page reloads anyway
      console.error('IT Checks report:', err);
      setLoadError(reportErrorText(err));
      // Results for other runs would be mislabelled by the URL and run picker: drop them.
      if (shownKeyRef.current !== key) {
        shownKeyRef.current = null;
        setReportKey(null);
        setReportData(null);
      }
    } finally { if (!stale()) setIsLoading(false); }
  }, []);

  // ── Keep IT Checks data in step with the URL ──
  // Entering IT Checks (click, Forward, refresh, link) loads it; leaving it
  // cancels any load in flight and drops the data so a late response can't
  // pull the page back. ITChecksView loads run changes itself while it is open;
  // loadedKeyRef stops this effect loading the same runs a second time.
  useEffect(() => {
    if (activeCheck === 'IT_Checks' && canViewIT) {
      if (loadedKeyRef.current !== runsKey) loadReport(runsKey ? runsKey.split('|') : null);
      return;
    }
    if (loadedKeyRef.current === null) return;
    loadSeq.current++;
    loadedKeyRef.current = null;
    shownKeyRef.current = null;
    setReportKey(null);
    setReportData(null);
    setAvailableRuns([]);
    setRunsMerged(null);
    setNewestDate(null);
    setOldestDate(null);
    setIsLoading(false);
    setRunsLoading(false);
    setLoadError('');
  }, [activeCheck, runsKey, canViewIT, loadReport]);

  // Re-validate one table and patch it into reportData. Returns the new
  // validation_result; throws on failure so the caller can report it.
  const handleRevalidateTable = useCallback(async (table) => {
    const data = await apiJson('/dq/validate_single_table', {
      method: 'POST',
      body: {
        pipeline_name:   table.pipeline_name,
        table_name:      table.table_name,
        source_schema:   table.source_schema,
        target_database: table.target_database,
        target_schema:   table.target_schema,
        snowflake_table: table.snowflake_table,
        source_db:       table.source_db || '',
      },
    });
    if (!data?.success || !data.validation_result) throw new Error(data?.message || data?.detail || 'Validation failed');
    if (isMountedRef.current) {
      setReportData(prev => {
        if (!prev?.pipeline_results) return prev;
        return {
          ...prev,
          pipeline_results: prev.pipeline_results.map(pipeline => {
            if (pipeline.pipeline_name !== table.pipeline_name || !pipeline.validation_results?.table_validations) return pipeline;
            return {
              ...pipeline,
              validation_results: {
                ...pipeline.validation_results,
                // Replace, don't merge: an old row_counts / error must not survive a fresh result.
                // Keep only the merge annotations (_source_db, _source_schema, …).
                table_validations: pipeline.validation_results.table_validations.map(t =>
                  t.table_name === table.table_name
                    && (t._source_db || '') === (table.source_db || '')
                    && (t._source_schema || pipeline.source_schema || 'Unknown') === table.source_schema
                    ? { ...Object.fromEntries(Object.entries(t).filter(([k]) => k.startsWith('_'))), ...data.validation_result }
                    : t
                )
              }
            };
          })
        };
      });
    }
    return data.validation_result;
  }, []);

  // ──────────────────────────────────────────────────────────────────────────
  // WELCOME SCREEN
  // ──────────────────────────────────────────────────────────────────────────
  // A link with an unknown suite, or one this person can't open, lands on the
  // picker with a clean URL instead of a page that doesn't match its address.
  if (rawCheck && !availableCheckTypes.includes(rawCheck)) {
    return <Navigate to={{ search: '' }} replace />;
  }
  // Run selections only mean something inside IT Checks.
  if (runsKey && activeCheck !== 'IT_Checks') {
    return <Navigate to={{ search: activeCheck ? `?check=${activeCheck}` : '' }} replace />;
  }

  if (!activeCheck) {
    if (!availableCheckTypes.length) return <NoSuites />;
    // Only one suite: skip the picker. Replace, so Back doesn't land here and bounce.
    if (availableCheckTypes.length === 1) {
      return <Navigate to={{ search: `?check=${availableCheckTypes[0]}` }} replace />;
    }

    return (
      <>
        {/* engine status sits in the breadcrumb bar on wide screens, beside the suites heading on small ones */}
        {!narrow && <BreadcrumbSlot><EngineBadge status={engineStatus} /></BreadcrumbSlot>}
        <DQEWelcome
          suites={welcomeSuites}
          onOpen={openCheckType}
          onPreload={preloadSuite}
          status={narrow ? <EngineBadge status={engineStatus} /> : null}
        />
      </>
    );
  }

  // Every suite gets its own error boundary (keyed, so switching suites clears a
  // crash) and a spinner while its code downloads the first time.
  // Back to the picker only makes sense with more than one suite to pick from;
  // with one, the picker sends you straight back.
  const backToPicker = canSwitch ? resetState : undefined;
  // Safety is a standalone dashboard: no way back to the picker from it.
  const suite = (node) => (
    <ErrorBoundary key={activeCheck} suite={SUITE_TITLES[activeCheck]} onBack={activeCheck === 'Safety_DQ' ? undefined : backToPicker}>
      {/* display:contents, so the suite still lays out against <main> as before */}
      <div className={picked ? 'dqe-suite-in' : undefined} style={{ display: 'contents' }}>
        <Suspense fallback={<SuiteLoading />}>{node}</Suspense>
      </div>
    </ErrorBoundary>
  );

  // Access to activeCheck was checked above: it is one of availableCheckTypes.
  if (activeCheck === 'Business_defined_checks') return suite(<BusinessDefinedChecks onBack={backToPicker} />);
  if (activeCheck === 'IND_CTA_DQ') return suite(<IndCtaDataQuality onBack={backToPicker} />);
  if (activeCheck === 'Safety_DQ') return suite(<SafetyDQ />);
  if (activeCheck === 'Data_Validation') return suite(<DataValidation onBack={backToPicker} />);

  return suite(
    <ITChecksView
      reportData={reportData}
      reportKey={reportKey}
      availableRuns={availableRuns}
      runsMerged={runsMerged}
      newestDate={newestDate}
      oldestDate={oldestDate}
      runsLoading={runsLoading}
      isLoading={isLoading}
      loadError={loadError}
      onLoadRuns={loadReport}
      onRevalidateTable={handleRevalidateTable}
      canRun={hasPermission('runITChecks')}
      canSwitch={canSwitch}
      onSwitch={resetState}
    />
  );
}

export default DataQualityEngine;