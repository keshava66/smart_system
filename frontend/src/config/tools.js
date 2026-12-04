import dqIcon            from "/icons/JJ_Icon_Analysis_RGB.svg";
import searchIcon        from "/icons/JJ_Icon_Search_RGB.svg";
import aiIcon            from "/icons/JJ_Icon_AI_RGB.svg";
import gearIcon          from "/icons/JJ_Icon_Gear_RGB.svg";
import commsIcon         from "/icons/JJ_Icon_Communication_RGB.svg";
import validationIcon    from "/icons/JJ_Icon_Records_Information_RGB.svg";
import unstructuredIcon  from "/icons/JJ_Icon_Data_Visualization.svg";
import infographicIcon   from "/icons/JJ_Icon_Presentation_RGB.svg";
import dataStudioIcon    from "/icons/JJ_Icon_Database_RGB.svg";
import dataApiIcon       from "/icons/JJ_Icon_Network_RGB.svg";
import auditIcon         from "/icons/JJ_Icon_Stationery_RGB.svg";
import pipelineIcon      from "/icons/JJ_Icon_Link_RGB.svg";
import evidenceFlowIcon  from "/icons/JJ_Icon_AI_RGB.svg";

export const TOOL_CATALOG = [
  {
    id: 'dqe',
    title: 'Data Quality Engine',
    description: 'Monitor and validate data migration with real-time quality checks, comprehensive validation reports, and detailed analytics.',
    icon: dqIcon, badge: 'NEW', path: '/dqe',
    permission: 'viewDQE', colorKey: 'red', category: 'Data',
    sections: [
      { label: 'IT Checks',               path: '/dqe?check=IT_Checks',               permission: 'viewITChecks' },
      { label: 'Data Validation',         path: '/dqe?check=Data_Validation',         permission: 'viewDataValidation' },
      { label: 'Business Defined Checks', path: '/dqe?check=Business_defined_checks', permission: 'viewBusinessChecks' },
      { label: 'IND/CTA Data Quality',        path: '/dqe?check=IND_CTA_DQ',                  permission: 'viewIndCtaQuality' },
      { label: 'Safety',                  path: '/dqe?check=Safety_DQ',               permission: 'viewSafetyDQ' },
    ],
    // Ordered: each param contributes one step to the breadcrumb, so
    // ?check=Business_defined_checks&tab=failed-rows reads
    // "Business Defined Checks › Failed rows".
    trail: [
      ['check', {
        IT_Checks: 'IT Checks',
        Data_Validation: 'Data Validation',
        Business_defined_checks: 'Business Defined Checks',
        IND_CTA_DQ: 'IND/CTA Data Quality',
        Safety_DQ: 'Safety',
      }],
      // Business Defined Checks' page tabs. Other checks use ?tab for their
      // own things (IT Checks: an opened table's tabs), so it counts only here.
      ['tab', {
        overview: 'Overview',
        'dataset-health': 'Dataset Info',
        trends: 'Trends',
        'failed-rows': 'Failed Rows',
        admin: 'Superuser',
        review: 'Review',
      }, { check: 'Business_defined_checks' }],
      ['indctatab', { overview: 'Overview', rules: 'Rules', issues: 'Issue explorer' }, { check: 'IND_CTA_DQ' }],
    ],
  },
  {
    id: 'rag',
    title: 'RAG (Retrieval-Augmented Generation)',
    description: 'Retrieve and generate answers from various document repositories using AI-powered retrieval-augmented generation.',
    icon: aiIcon, badge: null, path: '/rag',
    permission: 'viewRAG', colorKey: 'blue', category: 'AI',
    crumb: 'RAG',
    sections: [
      { label: 'RIMDocs Agentic', path: '/rag?tab=rimdocs-agentic', permission: 'viewRimDocsAgentic' },
      { label: 'RAG Evaluation',  path: '/rag/evaluation',          permission: 'viewRimDocsAgentic' },
      { label: 'Rimdocs Legacy Agentic RAG', path: '/rag?tab=rimdocs',         permission: 'viewRimDocsRAG' },
      { label: 'EPOD',            path: '/rag?tab=epod',            permission: 'viewEPodRAG' },
    ],
    trail: [
      ['tab', { epod: 'EPOD RAG', rimdocs: 'Rimdocs Legacy Agentic RAG', 'rimdocs-agentic': 'RIMDocs Agentic' }],
    ],
  },
  {
    id: 'fuzzy-match',
    title: 'Fuzzy Match',
    description: 'Search every Denodo view for a word or value, with typo tolerance, metadata search and Excel export.',
    icon: searchIcon, badge: null, path: '/fuzzy-match',
    permission: 'viewFuzzyMatch', colorKey: 'dgray', category: 'Data',
  },
  {
    id: 'evidenceflow',
    title: 'EvidenceFlow',
    description: 'Review original PBRER and DSUR PDFs, extract evidence linked to the source page, and export it for review.',
    icon: evidenceFlowIcon, badge: 'NEW', path: '/evidenceflow',
    permission: 'viewEvidenceFlow', colorKey: 'gray', category: 'Data',
  },
  {
    id: 'ai-chatbot',
    title: 'AI Assistant',
    description: 'Ask questions about your data, generate insights, and get instant answers.',
    icon: aiIcon, badge: null, path: '/ai-assistant',
    permission: 'viewAIChatbot', colorKey: 'violet', category: 'AI',
  },
  {
    id: 'pipeline-studio',
    title: 'Pipeline Studio',
    description: 'Open any StreamSets pipeline to see its flow, stages and parameters, extract it, and validate the Oracle / MariaDB source against Snowflake. Results can be written back for the IT Checks page.',
    icon: pipelineIcon, badge: 'NEW', path: '/pipeline-studio',
    permission: 'runStreamsetsExtractor', colorKey: 'blue', category: 'Data',
    trail: [
      ['ssview', { stages: 'All stages', params: 'Parameters', validate: 'Validate', history: 'History' }, { pipeline: true }],
    ],
  },
  {
    id: 'ingestion-lab',
    title: 'Ingestion Lab',
    description: 'Run your ingestion steps on the server, watch the live output and keep every run on record.',
    icon: validationIcon, badge: 'NEW', path: '/ingestion-lab',
    permission: 'viewIngestionLab', colorKey: 'gray', category: 'Data',
  },
  {
    id: 'data-api',
    title: 'Data API Export',
    description: 'Publish source tables as key-authenticated read-only APIs. Pick the columns, set a row limit, then hand out a URL that any tool can pull from on demand.',
    icon: dataApiIcon, badge: 'NEW', path: '/data-api',
    permission: 'manageDataAPIExports', colorKey: 'green', category: 'Data',
    // `api` is a user-created slug, so it is echoed back as-is rather than
    // looked up in a table.
    trail: [
      ['new', { 1: 'New API' }],
      ['api', null],
      ['tab', {
        overview: 'Overview', tables: 'Tables', endpoints: 'Endpoints',
        docs: 'Docs', activity: 'Activity',
      }, { api: true }],
    ],
  },
  {
    id: 'unstructured',
    title: 'Unstructured Explorer',
    description: 'Explore unstructured document sets - Virtual Regulator, IMMBOT, RIMDocs, EPOD, FDA and more - with filterable tables and charts.',
    icon: unstructuredIcon, badge: null, path: '/unstructured-explorer',
    permission: 'viewUnstructured', colorKey: 'orange', category: 'Explorers',
    // Same order and permissions as the doctype tabs (UNSTRUCTURED_TABS in config/permissions.js).
    sections: [
      { label: 'Virtual Regulator', path: '/unstructured-explorer?doctype=vr',        permission: 'viewUnstructuredVR' },
      { label: 'IMMBOT',            path: '/unstructured-explorer?doctype=immbot',    permission: 'viewUnstructuredIMMBOT' },
      { label: 'MirAI',             path: '/unstructured-explorer?doctype=mirai',     permission: 'viewUnstructuredMirAI' },
      { label: 'RMWCreate',         path: '/unstructured-explorer?doctype=rmwcreate', permission: 'viewUnstructuredRMWCreate' },
      { label: 'Q!',                path: '/unstructured-explorer?doctype=haq',       permission: 'viewUnstructuredHAQ' },
      { label: 'Nipocalimab',       path: '/unstructured-explorer?doctype=nipo',      permission: 'viewUnstructuredNipo' },
      { label: 'RIMDocs',           path: '/unstructured-explorer?doctype=rimdocs',   permission: 'viewUnstructuredRimDocs' },
      { label: 'EPOD',              path: '/unstructured-explorer?doctype=epod',      permission: 'viewUnstructuredEPOD' },
      { label: 'FDA and Others',    path: '/unstructured-explorer?doctype=fda',       permission: 'viewUnstructuredFDA' },
    ],
    trail: [
      ['doctype', {
        vr: 'Virtual Regulator', immbot: 'IMMBOT', mirai: 'MirAI', rmwcreate: 'RMWCreate', haq: 'Q!',
        nipo: 'Nipocalimab', rimdocs: 'RimDocs', epod: 'EPOD', fda: 'FDA & Others',
      }],
      // Switching document set keeps the others' settings in the URL, so
      // Virtual Regulator's scope only counts while it is the open set.
      ['vrscope', { internal: 'Internal', external: 'External', cortellis: 'Cortellis' }, { doctype: 'vr' }],
    ],
  },
  {
    id: 'gra-data-domains',
    title: 'Structured Explorer',
    description: 'Browse GRA data domains — sponsors, data stewards, and domain owners pulled live from Snowflake.',
    icon: infographicIcon, badge: null, path: '/gra-data-domains',
    permission: 'viewGraDataDomains', colorKey: 'red', category: 'Explorers',
  },
  {
    id: 'data-studio',
    title: 'Data Studio',
    description: 'Run SQL on Snowflake and Postgres, edit table rows in a live grid, browse S3 buckets and extract StreamSets pipeline reports — with filters, sorting, and exports to CSV, Excel, or JSON.',
    icon: dataStudioIcon, badge: 'NEW', path: '/data-studio',
    permission: 'viewDataStudio', colorKey: 'blue', category: 'Explorers',
    sections: [
      { label: 'Snowflake',   path: '/data-studio?pane=snowflake', permission: 'runSnowflakeQueryRunner' },
      { label: 'Postgres',    path: '/data-studio?pane=postgres',  permission: 'runPostgresStudio' },
      { label: 'Index Health', path: '/data-studio?pane=indexer',  permission: 'viewPGindexer' },
      { label: 'S3 Explorer', path: '/data-studio?pane=s3',        permission: 'runS3Explorer' },
      { label: 'StreamSets Extractor', path: '/data-studio?pane=streamsets', permission: 'runStreamsetsExtractor' },
      { label: 'Data Shuttle', path: '/data-studio?pane=shuttle', permission: 'runDataShuttle' },
    ],
    trail: [
      ['pane', { snowflake: 'Snowflake', postgres: 'Postgres', indexer: 'Index Health', s3: 'S3 Explorer', streamsets: 'StreamSets Extractor', shuttle: 'Data Shuttle' }],
    ],
  },
  {
    id: 'user-management',
    title: 'User Management',
    description: 'Manage user roles, permissions, and access controls across the platform. Assign AD group mappings and configure role-based access.',
    icon: gearIcon, badge: null, path: '/user-management',
    permission: 'viewUserManagement', colorKey: 'green', category: 'Admin',
    sections: [
      { label: 'Access Map', path: '/user-management?tab=groups' },
      { label: 'Roles',  path: '/user-management?tab=roles' },
      { label: 'Users',  path: '/user-management?tab=users' },
    ],
    trail: [
      ['tab', { groups: 'Access Map', roles: 'Roles & Permissions', users: 'Users' }],
    ],
  },
  {
    id: 'communication-center',
    title: 'Communication Center',
    description: 'Send updates, warnings and custom notices to portal users by email. Reuse saved templates and review everything that has been sent.',
    icon: commsIcon, badge: 'NEW', path: '/communication-center',
    permission: 'sendCommunications', colorKey: 'violet', category: 'Admin',
    sections: [
      { label: 'Compose',    path: '/communication-center?tab=compose' },
      { label: "What's New", path: '/communication-center?tab=whats-new' },
      { label: 'Queue',      path: '/communication-center?tab=queue' },
      { label: 'History',    path: '/communication-center?tab=history' },
    ],
    trail: [
      ['tab', {
        compose: 'Compose', 'whats-new': 'What’s new',
        queue: 'Queue', history: 'History',
      }],
    ],
  },
  {
    id: 'audit',
    title: 'Audit Log',
    description: 'See who is signed in right now and trace every sign-in, page view and role change across the portal, with filters and CSV export.',
    icon: auditIcon, badge: null, path: '/audit',
    permission: 'viewAudit', colorKey: 'orange', category: 'Admin',
    sections: [
      { label: 'System Logs', path: '/audit/system', permission: 'viewSystemLogs' },
    ],
  },
];

// NEW tools first, the rest in catalog order (sort is stable). The dashboard
// grid and the sidebar both go by this, so the two always agree.
export const newFirst = (tools) => [...tools].sort((a, b) => (b.badge === 'NEW') - (a.badge === 'NEW'));

// Paths, not ids - the sidebar's ids don't match the catalog's.
const DASHBOARD_ORDER = newFirst(TOOL_CATALOG).map(t => t.path);
export const dashboardRank = (path) => DASHBOARD_ORDER.indexOf(path);

export const findToolByPath = (pathname) =>
  TOOL_CATALOG.find(t => pathname === t.path || pathname.startsWith(`${t.path}/`));

// Walks a tool's trail table against the URL: one step per param that has a
// recognised value, in table order. A null label table means the value is
// user data (an API slug, say) and is shown verbatim; an unrecognised value
// is skipped. An entry's optional third item limits it to when other params
// hold given values ({ doctype: 'vr' }) or are present at all ({ api: true }),
// since pages leave one view's params in the URL while another is open.
// `params` on each step holds only the params up to that step, so linking to
// it returns to exactly that level.
const applies = (when, all) => !when || Object.entries(when).every(([k, v]) => (v === true ? all.has(k) : all.get(k) === v));

const walkTrail = (tool, search) => {
  const all = new URLSearchParams(search || '');
  const kept = new URLSearchParams();
  return (tool.trail || []).reduce((steps, [param, labels, when]) => {
    const value = all.get(param);
    if (!value || !applies(when, all)) return steps;
    const label = labels ? labels[value] : value;
    if (!label) return steps;
    kept.set(param, value);
    return [...steps, { label, param, params: kept.toString() }];
  }, []);
};

// Turns a live URL into something worth showing in "pick up where you left
// off": which tool, and how deep into it the user actually was.
// Returns null for anything outside the catalogue (login, audit, dashboard).
export const describeLocation = (pathname, search) => {
  const tool = findToolByPath(pathname);
  if (!tool) return null;
  return {
    toolId: tool.id,
    path: `${pathname}${search || ''}`,
    trail: walkTrail(tool, search).map((s) => s.label),
  };
};

export const HOME_PATH = '/dashboard';

// Each tool's accent (its `colorKey`), shared by the dashboard and the sidebar.
export const ACCENT_HEX = {
  red: '#eb1700', blue: '#0f68b2', violet: '#8c3bbb', green: '#328714',
  gray: '#6e6259', dgray: '#312c2a', orange: '#ff6017',
};

// Browser tab title: most specific first, the portal's name last.
export const pageTitle = (...parts) => [...parts, 'SmartHub'].filter(Boolean).join(' · ');

// The tab title for a breadcrumb trail: the page, its parent and its tool
// (the levels that tell open tabs and history entries apart), then SmartHub.
// "Failed Rows · Business Defined Checks · Data Quality Engine · SmartHub".
export const titleForTrail = (steps) => {
  const levels = steps.length === 1 ? [steps[0].label] : steps.filter((s) => !s.home).map((s) => s.label);
  const kept = levels.length <= 3 ? levels : [levels[0], levels[levels.length - 2], levels[levels.length - 1]];
  return pageTitle(...kept.reverse());
};

// Routes that sit under a tool without a query param of their own.
const CHILD_ROUTES = {
  '/rag/evaluation': { parent: 'rag', label: 'RAG Evaluation' },
  '/audit-edit': { parent: 'audit', label: 'Edit mode' },
  '/audit-edit-force': { parent: 'audit', label: 'Edit mode' },
  '/audit/system': { parent: 'audit', label: 'System Logs' },
};

// Pages outside the tool catalogue that still need a trail.
const STANDALONE_ROUTES = {
  '/about': 'About us',
};

// The breadcrumb for any portal URL: SmartHub home first, then the tool, then
// one step per level the URL encodes. Every step but the last carries `to`.
// Pages add deeper levels the URL can't name (a table's display name), or
// replace levels the page overrides, with useBreadcrumbExtra.
// Short names the breadcrumb switches to when the trail doesn't fit, before
// it folds levels away. The full name shows on hover.
const CRUMB_SHORT = {
  'Data Quality Engine': 'DQE',
  'Business Defined Checks': 'BDC',
  'IND/CTA Data Quality': 'IND/CTA DQ',
};
const withShort = (step) => (CRUMB_SHORT[step.label] ? { ...step, short: CRUMB_SHORT[step.label] } : step);

export const breadcrumbFor = (pathname, search) => {
  const home = { label: 'GRA-SmartHub', to: HOME_PATH, home: true };
  if (pathname === HOME_PATH || pathname === '/') return [{ label: 'Dashboard', home: true }];
  if (STANDALONE_ROUTES[pathname]) return [home, { label: STANDALONE_ROUTES[pathname] }];

  const tableView = pathname.match(/^\/data-api-view\/([^/]+)\/([^/]+)$/);
  if (tableView) {
    const [, apiId, alias] = tableView.map((part) => { try { return decodeURIComponent(part); } catch { return part; } });
    return [
      home,
      { label: 'Data API Export', to: '/data-api' },
      { label: apiId, to: `/data-api?api=${encodeURIComponent(apiId)}` },
      { label: alias },
    ];
  }

  const child = CHILD_ROUTES[pathname];
  const tool = child ? TOOL_CATALOG.find((t) => t.id === child.parent) : findToolByPath(pathname);
  if (!tool) return [home, { label: 'Page not found' }];

  // `param` names the URL level a step stands for ('tool' for the tool
  // itself), so a page can cut the trail at a level (useBreadcrumbExtra).
  const steps = [home, withShort({ label: tool.crumb || tool.title, to: tool.path, param: 'tool' })];
  if (child) steps.push({ label: child.label, to: pathname });
  else walkTrail(tool, search).forEach((s) => steps.push(withShort({ label: s.label, param: s.param, to: `${tool.path}?${s.params}` })));
  // The current level isn't a link, but keeps its address in `self` for a
  // page that adds levels under it.
  const last = steps[steps.length - 1];
  last.self = last.to;
  delete last.to;
  return steps;
};
