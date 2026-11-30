import type { CheckResult, Format, Report } from './types.js'

export interface RenderOptions {
  color?: boolean
  quiet?: boolean
  verbose?: boolean
}
const statuses = { PASS: '32', WARNING: '33', ERROR: '31', SKIPPED: '36' }
const htmlEscape = (value: unknown) =>
  String(value).replace(
    /[&<>"']/g,
    (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!,
  )
const markdown = (value: string) =>
  htmlEscape(value)
    .replace(/[\\`*_{}[\]()!#|]/g, '\\$&')
    .replace(/[\r\n]+/g, ' ')
const formatBytes = (value: number) =>
  value >= 1024 ** 2
    ? (value / 1024 ** 2).toFixed(2) + ' MiB'
    : value >= 1024
      ? (value / 1024).toFixed(1) + ' KiB'
      : value + ' B'

function terminal(report: Report, options: RenderOptions): string {
  const color = (text: string, mode: string) =>
    options.color ? `\x1b[${mode}m${text}\x1b[0m` : text
  const lines = options.quiet
    ? []
    : [
        color('RELEASEPROOF', '1'),
        'Ship packages, not surprises.',
        '',
        `${report.package.name}@${report.package.version}`,
      ]
  if (!options.quiet && report.size)
    lines.push(
      `Tarball ${formatBytes(report.size.compressed)} · ${report.size.fileCount} files · ${formatBytes(report.size.unpacked)} unpacked`,
    )
  if (!options.quiet)
    for (const result of report.checks) {
      lines.push(
        `  ${color(result.status.padEnd(7), statuses[result.status])} ${result.name} (${result.durationMs} ms)${result.reason ? ' · ' + result.reason : ''}`,
      )
      for (const probe of result.probes ?? []) {
        if (!options.verbose && probe.status === 'PASS') continue
        lines.push(`    ${probe.status} ${probe.name}${probe.reason ? ' · ' + probe.reason : ''}`)
        if (options.verbose && probe.process) {
          for (const stream of ['stdout', 'stderr'] as const)
            if (probe.process[stream].trim())
              lines.push(
                `      ${stream}\n${probe.process[stream]
                  .trimEnd()
                  .split('\n')
                  .map((line) => '        ' + line)
                  .join('\n')}`,
              )
        }
      }
    }
  if (report.diagnostics.length) lines.push('')
  for (const diagnostic of report.diagnostics) {
    lines.push(
      `${color(diagnostic.severity, statuses[diagnostic.severity])} ${diagnostic.ruleId}${diagnostic.file ? ' · ' + diagnostic.file : ''}`,
      `  ${diagnostic.message}`,
      `  Suggested fix: ${diagnostic.fix}`,
    )
  }
  lines.push(
    '',
    Object.entries(report.summary)
      .map(([status, count]) => `${count} ${status.toLowerCase()}`)
      .join(' · ') + ` · ${report.durationMs} ms`,
    color(report.verdict, report.exitCode ? '31;1' : '1'),
  )
  if (report.score) lines.push(`Release readiness ${report.score.overall}/100`)
  if (report.tempDirectory) lines.push(`Temporary directory: ${report.tempDirectory}`)
  return lines.join('\n').trimStart() + '\n'
}

function markdownReport(report: Report): string {
  const size = report.size
  const lines = [
    '# ReleaseProof',
    '',
    `**${report.verdict}**`,
    '',
    `Package ${markdown(report.package.name)}@${markdown(report.package.version)}`,
    '',
    `Generated ${report.timestamp} · ${report.durationMs} ms · Smoke testing ${report.smoke}`,
    '',
    '| Pass | Warning | Error | Skipped |',
    '| ---: | ---: | ---: | ---: |',
    `| ${report.summary.PASS} | ${report.summary.WARNING} | ${report.summary.ERROR} | ${report.summary.SKIPPED} |`,
    '',
  ]
  if (report.score) lines.push(`Release readiness **${report.score.overall}/100**`, '')
  if (size) {
    lines.push(
      '## Package size',
      '',
      `${formatBytes(size.compressed)} compressed · ${formatBytes(size.unpacked)} unpacked · ${size.fileCount} files`,
      '',
      ...size.largest.map((file) => `- ${markdown(file.path)} — ${formatBytes(file.size)}`),
      '',
    )
  }
  lines.push(
    '## Checks',
    '',
    ...report.checks.map(
      (item) =>
        `- **${item.status}** ${markdown(item.name)} (${item.durationMs} ms)${item.reason ? ' · ' + markdown(item.reason) : ''}`,
    ),
    '',
  )
  if (report.diagnostics.length) {
    lines.push('## Diagnostics', '')
    for (const item of report.diagnostics) {
      lines.push(
        `### ${item.ruleId}`,
        '',
        `**${item.severity}**${item.file ? ' · ' + markdown(item.file) : ''}`,
        '',
        markdown(item.message),
        '',
        markdown(item.fix),
        '',
        `[Rule documentation](${item.documentation})`,
        '',
      )
    }
  }
  return lines.join('\n')
}

function checkMarkup(item: CheckResult): string {
  const findings = item.diagnostics
    .map(
      (diagnostic) =>
        `<li><strong>${htmlEscape(diagnostic.ruleId)}</strong>${diagnostic.file ? ` <code>${htmlEscape(diagnostic.file)}</code>` : ''}<p>${htmlEscape(diagnostic.message)}</p><p class="fix">${htmlEscape(diagnostic.fix)}</p></li>`,
    )
    .join('')
  const probes =
    item.probes
      ?.map((probe) => {
        const run = probe.process
        const outputs = run
          ? (['stdout', 'stderr'] as const)
              .map((stream) =>
                run[stream]
                  ? `<div><strong>${stream}</strong><pre>${htmlEscape(run[stream])}</pre></div>`
                  : '',
              )
              .join('')
          : ''
        return `<li><strong>${probe.status}</strong> ${htmlEscape(probe.name)}${run ? ` · ${run.durationMs} ms` : ''}${probe.reason ? `<p>${htmlEscape(probe.reason)}</p>` : ''}${outputs}</li>`
      })
      .join('') ?? ''
  return `<details data-status="${item.status}"${item.status === 'ERROR' ? ' open' : ''}><summary><span class="tag ${item.status.toLowerCase()}">${item.status}</span> <strong>${htmlEscape(item.name)}</strong> <small>${item.durationMs} ms</small></summary>
    ${item.reason ? `<p>${htmlEscape(item.reason)}</p>` : ''}${findings ? `<ul>${findings}</ul>` : ''}${probes ? `<ul>${probes}</ul>` : ''}
    ${!item.reason && !findings && !probes ? '<p>Check completed without findings.</p>' : ''}</details>`
}

const categoryTitles = {
  metadata: 'Package metadata',
  artifact: 'Artifact',
  exports: 'Modules and exports',
  typescript: 'TypeScript',
  dependencies: 'Dependencies',
  cli: 'Command-line interface',
  secrets: 'Sensitive files',
  packageSize: 'Package size',
  consumer: 'Consumer testing',
}

function html(report: Report): string {
  const size = report.size
  const groups = [...new Set(report.checks.map((item) => item.category))]
    .map(
      (category) =>
        `<section data-group><h3>${categoryTitles[category]}</h3>${report.checks
          .filter((item) => item.category === category)
          .map(checkMarkup)
          .join('')}</section>`,
    )
    .join('')
  const table = size
    ? `<section aria-labelledby="size-title"><h2 id="size-title">Package size</h2><p>
    ${formatBytes(size.compressed)} compressed · ${formatBytes(size.unpacked)} unpacked · ${size.fileCount} files · ${formatBytes(size.bundledBytes)} bundled dependencies</p>
    <div class="tables"><table><caption>Largest files</caption><thead><tr><th scope="col">Path</th><th scope="col">Size</th></tr></thead><tbody>
    ${size.largest.map((file) => `<tr><td><code>${htmlEscape(file.path)}</code></td><td>${formatBytes(file.size)}</td></tr>`).join('')}</tbody></table>
    <table><caption>Size by extension</caption><thead><tr><th scope="col">Extension</th><th scope="col">Size</th></tr></thead><tbody>
    ${Object.entries(size.byExtension)
      .sort((a, b) => b[1] - a[1])
      .map(
        ([ext, bytes]) =>
          `<tr><td><code>${htmlEscape(ext)}</code></td><td>${formatBytes(bytes)}</td></tr>`,
      )
      .join('')}</tbody></table></div></section>`
    : ''
  const score = report.score
    ? `<p class="score">Release readiness <strong>${report.score.overall}/100</strong></p><p>${Object.entries(
        report.score.categories,
      )
        .map(
          ([category, value]) =>
            `${categoryTitles[category as keyof typeof categoryTitles]} ${value}%`,
        )
        .join(' · ')}</p>`
    : ''
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>ReleaseProof · ${htmlEscape(report.package.name)}</title><style>
:root{color-scheme:light dark;--bg:#f1f5f9;--surface:#fff;--ink:#0f172a;--muted:#475569;--border:#cbd5e1;--accent:#047857;--warn:#92400e;--error:#b91c1c}
@media(prefers-color-scheme:dark){:root:not([data-theme="light"]){--bg:#0a101e;--surface:#111c30;--ink:#f1f5f9;--muted:#b0bfd0;--border:#34445c;--accent:#6ee7b7;--warn:#fcd34d;--error:#fca5a5}}
:root[data-theme="dark"]{color-scheme:dark;--bg:#0a101e;--surface:#111c30;--ink:#f1f5f9;--muted:#b0bfd0;--border:#34445c;--accent:#6ee7b7;--warn:#fcd34d;--error:#fca5a5}
:root[data-theme="light"]{color-scheme:light}
*{box-sizing:border-box}body{background:var(--bg);color:var(--ink);margin:0;font:16px/1.55 'Inter',system-ui,sans-serif;overflow-wrap:anywhere}
main{width:min(1050px,calc(100% - 2rem));margin:auto;padding:1.5rem 0 3rem}header{display:flex;align-items:center;justify-content:space-between;gap:.75rem}header p{font-weight:800}
.hero{background:#0f172a;color:#f8fafc;border-radius:1rem;padding:clamp(1rem,4vw,3rem);margin-bottom:1.75rem}.hero h1{font-size:clamp(1.65rem,5vw,3.4rem);letter-spacing:-.045em;margin:.2rem 0}.hero p{color:#cbd5e1;margin:.35rem 0}.hero strong{color:#6ee7b7}
h2,h3,p{margin:0 0 .75rem}.section-title{margin-top:1.75rem}.counts,.filters,.tables{display:grid;gap:.75rem}.counts{grid-template-columns:repeat(4,minmax(0,1fr));margin:1rem 0}.counts div{background:var(--surface);border:1px solid var(--border);border-radius:.6rem;padding:.55rem .8rem}.counts strong{display:block;font-size:1.35rem}
.filters,.tables{grid-template-columns:2fr 1fr;margin:1rem 0;align-items:start}input,select,button{font:inherit;padding:.45rem .65rem;border:1px solid var(--border);border-radius:.45rem;background:var(--surface);color:var(--ink)}label{display:grid;gap:.2rem}button{cursor:pointer}
[data-group]{margin-bottom:1.2rem}details{background:var(--surface);border:1px solid var(--border);border-radius:.5rem;margin:.35rem 0;padding:.65rem;overflow:auto}summary{cursor:pointer}summary small{color:var(--muted);margin-left:.4rem}details p{margin:.45rem 0}details li{margin:.4rem 0}
.tag{font:700 .75rem/1.2 system-ui;display:inline-block;min-width:4.45rem}.pass,.fix{color:var(--accent)}.warning{color:var(--warn)}.error{color:var(--error)}.skipped{color:var(--muted)}
table{width:100%;border-collapse:collapse;background:var(--surface)}caption{text-align:left;font-weight:700}td,th{text-align:left;padding:.35rem .55rem;border-bottom:1px solid var(--border)}pre{white-space:pre-wrap;max-height:22rem;overflow:auto}
@media(max-width:620px){.filters,.tables{grid-template-columns:1fr}.counts{grid-template-columns:repeat(2,1fr)}}
</style></head><body><main>
<header><p>ReleaseProof</p><button id="theme" type="button">Switch theme</button></header>
<div class="hero"><p>Ship packages, not surprises.</p><h1>${report.verdict}</h1><p><strong>${htmlEscape(report.package.name)}@${htmlEscape(report.package.version)}</strong></p>
<p>${htmlEscape(report.timestamp)} · ${report.durationMs} ms · Smoke testing ${report.smoke}</p>${score}</div>
<div class="counts">${Object.entries(report.summary)
    .map(
      ([status, count]) =>
        `<div><strong class="${status.toLowerCase()}">${count}</strong>${status}</div>`,
    )
    .join('')}</div>
<section aria-labelledby="checks-title"><h2 class="section-title" id="checks-title">Verification checks</h2>
<div class="filters"><label>Search checks and diagnostics<input id="search" type="search" autocomplete="off"></label>
<label>Status <select id="status"><option value="">All statuses</option><option>PASS</option><option>WARNING</option><option>ERROR</option><option>SKIPPED</option></select></label></div>
<p id="empty" role="status" hidden>No checks match the filters.</p>${groups}</section>${table}</main>
<script>
const search = document.querySelector('#search');
const status = document.querySelector('#status');
const sections = [...document.querySelectorAll('[data-group]')];
function filter() {
  const term = search.value.trim().toLowerCase();
  let shown = 0;
  for (const section of sections) {
    let count = 0;
    for (const check of section.querySelectorAll('details')) {
      const match = (!status.value || check.dataset.status === status.value) && check.textContent.toLowerCase().includes(term);
      check.hidden = !match;
      if (match) count++;
    }
    section.hidden = !count;
    shown += count;
  }
  document.querySelector('#empty').hidden = shown !== 0;
}
search.addEventListener('input', filter);
status.addEventListener('change', filter);
document.querySelector('#theme').addEventListener('click', () => {
  const root = document.documentElement;
  const theme = root.dataset.theme || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
  root.dataset.theme = theme === 'dark' ? 'light' : 'dark';
});
</script></body></html>\n`
}

export function renderReport(
  report: Report,
  format: Format = 'terminal',
  options: RenderOptions = {},
): string {
  switch (format) {
    case 'terminal':
      return terminal(report, options)
    case 'json':
      return JSON.stringify(report, null, 2) + '\n'
    case 'markdown':
      return markdownReport(report)
    case 'html':
      return html(report)
    default:
      throw new TypeError('Unknown report format.')
  }
}
