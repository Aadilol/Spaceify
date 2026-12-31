import { open, readFile, writeFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { isListenBrainzArt, isPublicChart, maxPublicChartBytes, publicChartFile } from '../src/domain/public-chart.ts'
import type { PublicChart } from '../src/domain/public-chart.ts'

export function publicReleaseChart(chart: PublicChart): PublicChart {
  return {
    ...chart,
    catalog: chart.catalog.map((item) => {
      const entry = { ...item }
      delete entry.playedTitles
      if (entry.artwork && isListenBrainzArt(entry.artwork)) delete entry.artwork
      return entry
    }),
  }
}

export function addApprovedTitles(candidate: PublicChart, draft: PublicChart): PublicChart {
  const albums = new Map(draft.catalog.map(item => [item.id, item]))
  return {
    ...candidate,
    catalog: candidate.catalog.map(item => {
      if (!item.artist || item.catalogTracks) return item
      const source = albums.get(item.id)
      if (!source || source.name !== item.name || source.artist !== item.artist) throw new Error('Chart mismatch.')
      return source.playedTitles ? { ...item, playedTitles: source.playedTitles } : item
    }),
  }
}

function parseChart(bytes: Uint8Array, release = false): PublicChart {
  const chart: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  if (release && typeof chart === 'object' && chart !== null && 'approvedPlayedTitles' in chart &&
    chart.approvedPlayedTitles === true && 'chart' in chart && Object.keys(chart).length === 2 && isPublicChart(chart.chart)) {
    if (chart.chart.catalog.some(item => (item.catalogTracks && item.playedTitles) || (item.artwork && isListenBrainzArt(item.artwork)))) {
      throw new Error('Invalid shared title candidate.')
    }
    return chart.chart
  }
  if (!isPublicChart(chart)) throw new Error('Invalid owner chart.')
  return release ? checkPublicCandidate(chart) : chart
}

export async function fetchApprovedChart(source: string, request: typeof fetch = fetch): Promise<PublicChart> {
  const url = new URL(source)
  if (url.protocol !== 'https:' || !/^[a-z0-9-]+\.public\.blob\.vercel-storage\.com$/.test(url.hostname) ||
      url.username || url.password || url.port || url.search || url.hash || !url.pathname.endsWith('.json')) {
    throw new Error('Expected a public Vercel Blob JSON URL.')
  }
  const response = await request(url, { redirect: 'error', signal: AbortSignal.timeout(20_000) })
  if (!response.ok || !response.body || Number(response.headers.get('Content-Length')) > maxPublicChartBytes) {
    await response.body?.cancel()
    throw new Error('Approved chart unavailable or too large.')
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let bytes = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    bytes += value.byteLength
    if (bytes > maxPublicChartBytes) {
      await reader.cancel()
      throw new Error('Approved chart too large.')
    }
    chunks.push(value)
  }
  return parseChart(Buffer.concat(chunks), true)
}

function checkPublicCandidate(chart: PublicChart) {
  if (chart.catalog.some((item) => item.playedTitles || (item.artwork && isListenBrainzArt(item.artwork)))) {
    throw new Error('The approved chart must be a prepared public candidate.')
  }
  return chart
}

async function run() {
  if (process.argv[2] === '--prepare') {
    const draft = await open('.owner-review/' + publicChartFile, 'r')
    try {
      if ((await draft.stat()).size > maxPublicChartBytes) throw new Error('Owner draft too large.')
      const share = process.argv.includes('--share-played-titles')
      const source = parseChart(await draft.readFile())
      const chart = share
        ? addApprovedTitles(checkPublicCandidate(parseChart(await readFile('.owner-review/public-candidate.json'))), source)
        : publicReleaseChart(source)
      const payload = JSON.stringify(share ? { approvedPlayedTitles: true, chart } : chart)
      if (Buffer.byteLength(payload) > maxPublicChartBytes) throw new Error('Candidate too large.')
      const file = share ? 'public-with-titles.json' : 'public-candidate.json'
      await writeFile('.owner-review/' + file, payload, { mode: 0o600 })
      console.log('Public candidate saved for review.')
    } finally {
      await draft.close()
    }
  } else if (process.argv[2] === '--publish') {
    const source = process.env.LISTENING_MAP_APPROVED_CHART_URL
    if (!source) throw new Error('Set LISTENING_MAP_APPROVED_CHART_URL to your reviewed public candidate URL.')
    const chart = await fetchApprovedChart(source).catch(() => {
      throw new Error('The approved chart could not be fetched or validated.')
    })
    await writeFile('dist/' + publicChartFile, JSON.stringify(chart), { flag: 'wx' })
    console.log('Reviewed owner chart staged for the static deployment.')
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  void run().catch((error: unknown) => {
    console.error(error instanceof Error && (error.message.startsWith('Set LISTENING_MAP_') || error.message.startsWith('The approved chart'))
      ? error.message : 'Could not prepare the owner chart.')
    process.exitCode = 1
  })
}
