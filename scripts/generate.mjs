import { mkdir, writeFile } from 'node:fs/promises'

const LOGIN = process.env.GH_LOGIN || 'RaitisVilums'
const TOKEN = process.env.STATS_TOKEN

const C = {
  bg: '#0B0E11',
  surface: '#10151A',
  raised: '#161D24',
  line: '#26323C',
  text: '#E8EEF2',
  muted: '#9EADB8',
  subtle: '#7F909D',
  accent: '#22D3EE',
  html: '#F5A524',
  react: '#7CC5FF',
  next: '#C5F05C',
}
const SANS = "'IBM Plex Sans', -apple-system, 'Segoe UI', Helvetica, Arial, sans-serif"
const MONO = "'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, Consolas, monospace"
const PALETTE = [C.accent, C.react, C.next, C.html, '#4ADE80', '#FF7B7B']
const HEAT = [C.raised, '#0B2F38', '#0E5A6B', '#16A3BF', C.accent]
const WIDTH = 840

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const fmt = (n) => Number(n).toLocaleString('en-US')

const svg = (height, body) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${height}" viewBox="0 0 ${WIDTH} ${height}" role="img">
<rect x="0.5" y="0.5" width="${WIDTH - 1}" height="${height - 1}" fill="${C.bg}" stroke="${C.line}"/>
${body}
</svg>
`

const text = (x, y, content, { size = 14, fill = C.text, font = SANS, weight = 400, anchor = 'start', spacing = 0 } = {}) =>
  `<text x="${x}" y="${y}" fill="${fill}" font-family="${font}" font-size="${size}" font-weight="${weight}" text-anchor="${anchor}" letter-spacing="${spacing}">${esc(content)}</text>`

const eyebrow = (label, updated) =>
  text(32, 40, label, { size: 12, fill: C.accent, font: MONO, spacing: 1 }) +
  (updated ? text(WIDTH - 32, 40, `updated ${updated}`, { size: 12, fill: C.subtle, font: MONO, anchor: 'end' }) : '')

const waiting = (height, label) =>
  svg(height, eyebrow(label) + text(32, 84, 'Waiting for the first run of the stats workflow.', { size: 15, fill: C.muted }))

async function graphql(query, variables, attempt = 1) {
  const res = await fetch('https://api.github.com/graphql', {
    method: 'POST',
    headers: { Authorization: `bearer ${TOKEN}`, 'Content-Type': 'application/json', 'User-Agent': 'profile-stats' },
    body: JSON.stringify({ query, variables }),
  })
  if (res.status >= 500 && attempt < 4) {
    await new Promise((r) => setTimeout(r, attempt * 2000))
    return graphql(query, variables, attempt + 1)
  }
  const body = await res.text()
  const json = body.startsWith('{') ? JSON.parse(body) : null
  if (!res.ok || !json || json.errors) throw new Error(`GitHub API ${res.status}: ${json ? JSON.stringify(json.errors || json) : body.slice(0, 200)}`)
  return json.data
}

// GitHub's contributionsCollection hides private work from fine-grained tokens,
// so contributions are counted from each repository the token can read.
const DAY = 24 * 3600 * 1000
const SINCE = new Date(Date.now() - 365 * DAY)
const dayKey = (iso) => iso.slice(0, 10)

async function fetchUserId() {
  const data = await graphql(`query($login: String!) { user(login: $login) { id } }`, { login: LOGIN })
  return data.user.id
}

async function fetchRepositories(userId) {
  const repos = []
  let cursor = null
  do {
    const data = await graphql(
      `query($login: String!, $cursor: String, $since: GitTimestamp!, $userId: ID!) {
        user(login: $login) {
          repositories(first: 20, after: $cursor, isFork: false, ownerAffiliations: [OWNER, COLLABORATOR, ORGANIZATION_MEMBER]) {
            pageInfo { hasNextPage endCursor }
            nodes {
              name
              owner { login }
              isPrivate
              languages(first: 20, orderBy: { field: SIZE, direction: DESC }) { edges { size node { name } } }
              defaultBranchRef { target { ... on Commit { history(since: $since, author: { id: $userId }) { totalCount } } } }
            }
          }
        }
      }`,
      { login: LOGIN, cursor, since: SINCE.toISOString(), userId },
    )
    const page = data.user.repositories
    repos.push(...page.nodes)
    cursor = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null
  } while (cursor)
  return repos
}

async function fetchCommitDates(repo, userId) {
  const dates = []
  let cursor = null
  do {
    const data = await graphql(
      `query($owner: String!, $name: String!, $cursor: String, $since: GitTimestamp!, $userId: ID!) {
        repository(owner: $owner, name: $name) {
          defaultBranchRef { target { ... on Commit {
            history(first: 100, after: $cursor, since: $since, author: { id: $userId }) {
              pageInfo { hasNextPage endCursor }
              nodes { committedDate }
            }
          } } }
        }
      }`,
      { owner: repo.owner.login, name: repo.name, cursor, since: SINCE.toISOString(), userId },
    )
    const history = data.repository.defaultBranchRef.target.history
    dates.push(...history.nodes.map((n) => n.committedDate))
    cursor = history.pageInfo.hasNextPage ? history.pageInfo.endCursor : null
  } while (cursor)
  return dates
}

async function searchPullRequests(query) {
  const dates = []
  let total = 0
  let cursor = null
  do {
    const data = await graphql(
      `query($q: String!, $cursor: String) {
        search(type: ISSUE, query: $q, first: 100, after: $cursor) {
          issueCount
          pageInfo { hasNextPage endCursor }
          nodes { ... on PullRequest { createdAt } }
        }
      }`,
      { q: query, cursor },
    )
    total = data.search.issueCount
    dates.push(...data.search.nodes.map((n) => n.createdAt).filter(Boolean))
    cursor = data.search.pageInfo.hasNextPage ? data.search.pageInfo.endCursor : null
  } while (cursor)
  return { total, dates }
}

function buildCalendar(dates) {
  const counts = new Map()
  for (const d of dates) counts.set(dayKey(d), (counts.get(dayKey(d)) || 0) + 1)
  const today = new Date(`${dayKey(new Date().toISOString())}T00:00:00Z`)
  const start = new Date(today.getTime() - 364 * DAY)
  start.setUTCDate(start.getUTCDate() - start.getUTCDay())
  const weeks = []
  for (let t = start.getTime(); t <= today.getTime(); t += DAY) {
    const date = new Date(t)
    if (date.getUTCDay() === 0) weeks.push({ contributionDays: [] })
    const key = dayKey(date.toISOString())
    weeks.at(-1).contributionDays.push({ date: key, contributionCount: counts.get(key) || 0 })
  }
  return weeks
}

async function fetchContributions(repos, userId) {
  const since = dayKey(SINCE.toISOString())
  const active = repos.filter((r) => r.defaultBranchRef?.target?.history?.totalCount > 0)
  const commitDates = []
  for (const r of active) commitDates.push(...(await fetchCommitDates(r, userId)))
  const prs = await searchPullRequests(`is:pr author:${LOGIN} created:>=${since}`)
  const reviews = await searchPullRequests(`is:pr reviewed-by:${LOGIN} -author:${LOGIN} updated:>=${since}`)
  const total = commitDates.length + prs.total + reviews.total
  return {
    totalCommitContributions: commitDates.length,
    totalPullRequestContributions: prs.total,
    totalPullRequestReviewContributions: reviews.total,
    contributionCalendar: { totalContributions: total, weeks: buildCalendar([...commitDates, ...prs.dates]) },
  }
}

function streaks(days) {
  let longest = 0
  let run = 0
  for (const d of days) {
    run = d.contributionCount > 0 ? run + 1 : 0
    longest = Math.max(longest, run)
  }
  let current = 0
  let i = days.length - 1
  if (i >= 0 && days[i].contributionCount === 0) i--
  for (; i >= 0 && days[i].contributionCount > 0; i--) current++
  return { current, longest }
}

function overviewCard(c, repos, updated) {
  const days = c.contributionCalendar.weeks.flatMap((w) => w.contributionDays)
  const { current, longest } = streaks(days)
  const privateCount = repos.filter((r) => r.isPrivate).length
  const cells = [
    ['Contributions', fmt(c.contributionCalendar.totalContributions), C.accent],
    ['Commits', fmt(c.totalCommitContributions), C.next],
    ['Pull requests', fmt(c.totalPullRequestContributions), C.react],
    ['Code reviews', fmt(c.totalPullRequestReviewContributions), C.html],
    ['Repositories', `${fmt(repos.length)}`, C.accent, `${fmt(privateCount)} private`],
    ['Streak', `${current}d`, C.next, `longest ${longest}d`],
  ]
  const colW = (WIDTH - 64) / 3
  const body = cells
    .map(([label, value, color, note], i) => {
      const col = i % 3
      const row = Math.floor(i / 3)
      const x = 32 + col * colW
      const y = 72 + row * 92
      return (
        `<rect x="${x}" y="${y}" width="${colW}" height="92" fill="${C.surface}" stroke="${C.line}"/>` +
        `<rect x="${x}" y="${y}" width="3" height="92" fill="${color}"/>` +
        text(x + 20, y + 30, label.toUpperCase(), { size: 11, fill: C.muted, font: MONO, spacing: 1 }) +
        text(x + 20, y + 70, value, { size: 30, weight: 600 }) +
        (note ? text(x + colW - 16, y + 70, note, { size: 12, fill: C.subtle, font: MONO, anchor: 'end' }) : '')
      )
    })
    .join('\n')
  return svg(296, eyebrow('GITHUB · LAST 12 MONTHS · PRIVATE REPOS INCLUDED', updated) + body)
}

function languagesCard(repos, updated) {
  const totals = new Map()
  for (const r of repos)
    for (const e of r.languages.edges) totals.set(e.node.name, (totals.get(e.node.name) || 0) + e.size)
  const sorted = [...totals.entries()].sort((a, b) => b[1] - a[1])
  const sum = sorted.reduce((s, [, v]) => s + v, 0) || 1
  const top = sorted.slice(0, 6)
  const rest = sorted.slice(6).reduce((s, [, v]) => s + v, 0)
  const items = top.map(([name, size], i) => ({ name, share: size / sum, color: PALETTE[i] }))
  if (rest > 0) items.push({ name: 'Other', share: rest / sum, color: C.subtle })

  const barW = WIDTH - 64
  let x = 32
  const bar = items
    .map((it) => {
      const w = Math.max(it.share * barW, 2)
      const r = `<rect x="${x.toFixed(1)}" y="64" width="${w.toFixed(1)}" height="10" fill="${it.color}"/>`
      x += w
      return r
    })
    .join('')
  const colW = barW / 2
  const rows = items
    .map((it, i) => {
      const cx = 32 + (i % 2) * colW
      const cy = 108 + Math.floor(i / 2) * 30
      return (
        `<rect x="${cx}" y="${cy - 10}" width="10" height="10" fill="${it.color}"/>` +
        text(cx + 20, cy, it.name, { size: 15 }) +
        text(cx + colW - 24, cy, `${(it.share * 100).toFixed(1)}%`, { size: 13, fill: C.muted, font: MONO, anchor: 'end' })
      )
    })
    .join('\n')
  const height = 108 + Math.ceil(items.length / 2) * 30 + 8
  return svg(height, eyebrow('LANGUAGES · BY CODE SIZE · ALL REPOS', updated) + bar + rows)
}

function activityCard(c, updated) {
  const weeks = c.contributionCalendar.weeks
  const max = Math.max(1, ...weeks.flatMap((w) => w.contributionDays.map((d) => d.contributionCount)))
  const level = (n) => (n === 0 ? 0 : Math.min(4, Math.ceil((n / max) * 4)))
  const cell = 11
  const gap = 3
  const left = 32 + Math.max(0, (WIDTH - 64 - weeks.length * (cell + gap)) / 2)
  const top = 92
  const months = []
  let lastMonth = -1
  const squares = weeks
    .map((w, wi) =>
      w.contributionDays
        .map((d) => {
          const date = new Date(`${d.date}T00:00:00Z`)
          const dow = date.getUTCDay()
          if (dow === 0 && date.getUTCMonth() !== lastMonth) {
            lastMonth = date.getUTCMonth()
            months.push({ x: left + wi * (cell + gap), label: date.toLocaleString('en-US', { month: 'short', timeZone: 'UTC' }) })
          }
          return `<rect x="${left + wi * (cell + gap)}" y="${top + dow * (cell + gap)}" width="${cell}" height="${cell}" fill="${HEAT[level(d.contributionCount)]}"/>`
        })
        .join(''),
    )
    .join('\n')
  const monthLabels = months
    .filter((m, i) => i === 0 || m.x - months[i - 1].x > 30)
    .map((m) => text(m.x, top - 10, m.label, { size: 11, fill: C.subtle, font: MONO }))
    .join('')
  const legendY = top + 7 * (cell + gap) + 24
  const legend =
    text(WIDTH - 32 - 5 * (cell + gap) - 44, legendY, 'less', { size: 11, fill: C.subtle, font: MONO, anchor: 'end' }) +
    HEAT.map((f, i) => `<rect x="${WIDTH - 32 - 5 * (cell + gap) - 36 + i * (cell + gap)}" y="${legendY - 10}" width="${cell}" height="${cell}" fill="${f}"/>`).join('') +
    text(WIDTH - 32, legendY, 'more', { size: 11, fill: C.subtle, font: MONO, anchor: 'end' })
  const label = `ACTIVITY · ${fmt(c.contributionCalendar.totalContributions)} CONTRIBUTIONS IN THE LAST YEAR`
  return svg(legendY + 24, eyebrow(label, updated) + monthLabels + squares + legend)
}

function headerCard() {
  const layers = [
    { tag: 'L3', name: 'Full Stack', color: C.next },
    { tag: 'L2', name: 'React / TypeScript', color: C.react },
    { tag: 'L1', name: 'HTML/CSS/JS', color: C.html, active: true },
  ]
  const rx = 452
  const rw = WIDTH - 32 - rx
  const rows = layers
    .map((l, i) => {
      const y = 96 + i * 60
      return (
        (l.active ? `<rect x="${rx}" y="${y}" width="${rw}" height="60" fill="${C.surface}"/><rect x="${rx}" y="${y}" width="${rw}" height="2" fill="${C.html}"/>` : '') +
        `<line x1="${rx}" y1="${y}" x2="${rx + rw}" y2="${y}" stroke="${C.line}"/>` +
        text(rx + 16, y + 36, l.tag, { size: 13, fill: l.color, font: MONO, weight: 600 }) +
        text(rx + 56, y + 37, l.name, { size: 18, weight: 700 }) +
        text(rx + rw - 16, y + 36, l.active ? '[_ kB] reading' : '[_ kB] open +', { size: 12, fill: C.muted, font: MONO, anchor: 'end' })
      )
    })
    .join('\n')
  const l0y = 96 + 3 * 60
  const l0 =
    `<line x1="${rx}" y1="${l0y}" x2="${rx + rw}" y2="${l0y}" stroke="${C.line}"/>` +
    text(rx + 16, l0y + 34, 'L0', { size: 13, fill: C.subtle, font: MONO, weight: 600 }) +
    text(rx + 56, l0y + 35, 'The browser — HTTP, parsing, rendering.', { size: 14, fill: C.muted }) +
    `<line x1="${rx}" y1="${l0y + 56}" x2="${rx + rw}" y2="${l0y + 56}" stroke="${C.line}"/>`

  const nav =
    text(32, 42, '<rv/>', { size: 17, fill: C.accent, font: MONO, weight: 600 }) +
    text(92, 42, 'Raitis Viļums', { size: 15, fill: C.muted }) +
    ['L1', 'L2', 'L3']
      .map((t, i) => {
        const x = WIDTH - 32 - (3 - i) * 46
        return (
          `<rect x="${x}" y="16" width="46" height="38" fill="${i === 0 ? C.raised : C.bg}" stroke="${C.line}"/>` +
          (i === 0 ? `<rect x="${x}" y="52" width="46" height="2" fill="${C.html}"/>` : '') +
          text(x + 23, 41, t, { size: 14, fill: i === 0 ? C.html : C.muted, font: MONO, anchor: 'middle' })
        )
      })
      .join('') +
    `<line x1="0" y1="70" x2="${WIDTH}" y2="70" stroke="${C.line}"/>`

  const hero =
    text(32, 112, 'FRONTEND DEVELOPER  •  LATVIA  •  RIGA', { size: 12, fill: C.accent, font: MONO, spacing: 1 }) +
    text(32, 166, 'I build with AI.', { size: 38, weight: 700, fill: C.muted, spacing: -1 }) +
    text(32, 216, 'I can build without it.', { size: 38, weight: 700, spacing: -1 }) +
    text(32, 262, 'React, Next.js and TypeScript, from the platform up.', { size: 16, fill: C.muted }) +
    text(32, 286, 'Most of my work lives in private repositories.', { size: 16, fill: C.muted }) +
    `<line x1="32" y1="318" x2="420" y2="318" stroke="${C.line}"/>` +
    text(32, 344, 'Pick a layer at raitisvilums.dev :)', { size: 13, fill: C.muted, font: MONO })

  return svg(376, nav + hero + rows + l0)
}

async function main() {
  await mkdir('stats', { recursive: true })
  await mkdir('assets', { recursive: true })
  await writeFile('assets/header.svg', headerCard())

  if (!TOKEN) {
    await writeFile('stats/overview.svg', waiting(120, 'GITHUB · LAST 12 MONTHS · PRIVATE REPOS INCLUDED'))
    await writeFile('stats/languages.svg', waiting(120, 'LANGUAGES · BY CODE SIZE · ALL REPOS'))
    await writeFile('stats/activity.svg', waiting(120, 'ACTIVITY · LAST YEAR'))
    console.log('STATS_TOKEN not set: wrote placeholder cards')
    return
  }

  const userId = await fetchUserId()
  const repos = await fetchRepositories(userId)
  const contributions = await fetchContributions(repos, userId)
  const updated = new Date().toISOString().slice(0, 10)
  await writeFile('stats/overview.svg', overviewCard(contributions, repos, updated))
  await writeFile('stats/languages.svg', languagesCard(repos, updated))
  await writeFile('stats/activity.svg', activityCard(contributions, updated))
  console.log(`Wrote stats for ${repos.length} repositories`)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
