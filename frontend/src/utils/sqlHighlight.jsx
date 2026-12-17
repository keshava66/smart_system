/* eslint-disable react-refresh/only-export-components */
import React from 'react';

/* SQL colouring for the "View SQL" dialogs. Returns React nodes, so nothing in
   the query is ever treated as markup. Colours are J&J tints picked to read on
   the dark (jj-gray-08) code panel. */

const KEYWORDS = [
  'SELECT', 'FROM', 'WHERE', 'AND', 'OR', 'NOT', 'IN', 'IS', 'NULL', 'AS', 'ON', 'JOIN', 'LEFT', 'RIGHT', 'INNER',
  'OUTER', 'FULL', 'CROSS', 'GROUP', 'BY', 'ORDER', 'HAVING', 'LIMIT', 'OFFSET', 'WITH', 'MATERIALIZED', 'CASE',
  'WHEN', 'THEN', 'ELSE', 'END', 'DISTINCT', 'UNION', 'ALL', 'ASC', 'DESC', 'NULLS', 'LAST', 'FIRST', 'GROUPING',
  'SETS', 'ROLLUP', 'CUBE', 'BETWEEN', 'LIKE', 'ILIKE', 'EXISTS', 'OVER', 'PARTITION', 'INTERVAL', 'DATE',
  'TIMESTAMP', 'TEXT', 'VARCHAR', 'NUMERIC', 'INTEGER', 'BOOLEAN', 'TRUE', 'FALSE', 'QUALIFY', 'USING', 'VALUES',
  'INSERT', 'INTO', 'UPDATE', 'SET', 'DELETE', 'CREATE', 'TABLE', 'VIEW', 'COPY', 'TO', 'STDOUT', 'FILTER', 'ROWS',
  'FETCH', 'NEXT', 'ONLY', 'TOP', 'LATERAL',
];

const RULES = [
  ['comment', String.raw`--[^\n]*|/\*[\s\S]*?\*/`],
  ['string', String.raw`'(?:''|[^'])*'`],
  ['ident', String.raw`"(?:""|[^"])*"`],
  ['param', String.raw`%s|\$\d+|\?`],
  ['number', String.raw`\b\d+(?:\.\d+)?\b`],
  ['keyword', String.raw`\b(?:${KEYWORDS.join('|')})\b`],
  ['func', String.raw`\b[A-Za-z_][\w.]*(?=\s*\()`],
];
const RE = new RegExp(RULES.map(([, r]) => `(${r})`).join('|'), 'gi');

export const SQL_COLORS = {
  keyword: { color: '#69d0ff', fontWeight: 700 },   // jj-blue-01
  func: { color: '#b19beb' },                         // jj-violet-01
  string: { color: '#53ce76' },                       // jj-green-01
  ident: { color: '#ffb48a' },                        // jj-orange-03, lightened for the dark panel
  number: { color: '#fbe058' },                       // jj-yellow-01
  param: { color: '#ff8a7a', fontWeight: 700 },       // jj-red, lightened
  comment: { color: '#a39992', fontStyle: 'italic' }, // jj-gray-05
};

// One-line queries get a line break before each main clause so they read top
// to bottom. Queries that already have line breaks are left as written.
export function formatSql(sql) {
  if (!sql || sql.includes('\n')) return sql;
  return sql
    .replace(/\s+(FROM|WHERE|GROUP BY|ORDER BY|HAVING|LIMIT|OFFSET|UNION ALL|UNION|LEFT JOIN|INNER JOIN|JOIN)\b/gi, '\n$1')
    .replace(/\s+(AND)\b(?![^(]*\))/gi, '\n  $1');
}

export function highlightSql(raw) {
  const sql = formatSql(raw);
  if (!sql) return null;
  const out = [];
  let last = 0;
  let key = 0;
  sql.replace(RE, (m, ...groups) => {
    const at = groups[RULES.length];
    const kind = RULES[groups.slice(0, RULES.length).findIndex(g => g !== undefined)][0];
    if (at > last) out.push(sql.slice(last, at));
    out.push(<span key={key++} style={SQL_COLORS[kind]}>{m}</span>);
    last = at + m.length;
    return m;
  });
  if (last < sql.length) out.push(sql.slice(last));
  return out;
}

export function SqlLegend() {
  const items = [['keyword', 'Keyword'], ['func', 'Function'], ['ident', 'Column'], ['string', 'Text'], ['number', 'Number'], ['param', 'Filter value']];
  return (
    <div className="flex flex-wrap gap-x-4 gap-y-1 mt-2.5 text-[11px] font-johnson-text text-jj-gray-06">
      {items.map(([k, label]) => (
        <span key={k} className="inline-flex items-center gap-1.5">
          <span className="w-2 h-2 rounded-[2px]" style={{ background: SQL_COLORS[k].color }} />{label}
        </span>
      ))}
    </div>
  );
}
