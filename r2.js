import { createHash, createHmac } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { Readable } from 'node:stream'

const encodeSegment = segment =>
  encodeURIComponent(segment).replace(/[!'()*]/g, ch => '%' + ch.charCodeAt(0).toString(16).toUpperCase())

const sha256Hex = value => createHash('sha256').update(value).digest('hex')
const emptyHash = sha256Hex('')
const hmac = (key, value) => createHmac('sha256', key).update(value).digest()

async function readErrorDetail(response) {
  const text = await response.text().catch(() => '')
  const code = /<Code>([^<]+)<\/Code>/.exec(text)?.[1]
  const message = /<Message>([^<]+)<\/Message>/.exec(text)?.[1]
  if (code || message) return `${response.status} ${[code, message].filter(Boolean).join(': ')}`
  return `${response.status}${text ? ' ' + text.slice(0, 120).replace(/\s+/g, ' ') : ''}`
}

function signingKey(secret, dateStamp, region, service) {
  const kDate = hmac('AWS4' + secret, dateStamp)
  const kRegion = hmac(kDate, region)
  const kService = hmac(kRegion, service)
  return hmac(kService, 'aws4_request')
}

function canonicalPath(path) {
  return path.split('/').map(encodeSegment).join('/')
}

function canonicalQuery(params) {
  return [...params.entries()]
    .sort(([a, av], [b, bv]) => a === b ? (av < bv ? -1 : av > bv ? 1 : 0) : (a < b ? -1 : 1))
    .map(([k, v]) => encodeSegment(k) + '=' + encodeSegment(v))
    .join('&')
}

function parseContentRange(header) {
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(header || '')
  if (!match) return null
  return {
    start: Number(match[1]),
    end: Number(match[2]),
    totalSize: match[3] === '*' ? null : Number(match[3])
  }
}

function inferRegion(endpointUrl, explicitRegion) {
  if (explicitRegion) return explicitRegion.trim()
  const b2 = /^https:\/\/s3\.([a-z0-9-]+)\.backblazeb2\.com/i.exec(endpointUrl)
  if (b2) return b2[1]
  return 'auto'
}

export function createR2Cache({
  accountId = process.env.R2_ACCOUNT_ID || '',
  endpoint = process.env.R2_ENDPOINT || '',
  region: explicitRegion = process.env.R2_REGION || '',
  bucket = process.env.R2_BUCKET || '',
  accessKeyId = process.env.R2_ACCESS_KEY_ID || '',
  secretAccessKey = process.env.R2_SECRET_ACCESS_KEY || '',
  publicUrl = process.env.R2_PUBLIC_URL || '',
  direct = process.env.R2_DIRECT === '1',
  fetcher = fetch
} = {}) {
  bucket = bucket.trim().replace(/^\/+|\/+$/g, '')
  accessKeyId = accessKeyId.trim()
  secretAccessKey = secretAccessKey.trim()
  const rawEndpoint = (endpoint || (accountId ? `https://${accountId.trim()}.r2.cloudflarestorage.com` : '')).trim().replace(/\/+$/, '')
  const baseEndpoint = rawEndpoint && !/^https?:\/\//i.test(rawEndpoint) ? 'https://' + rawEndpoint : rawEndpoint
  const rawPublic = publicUrl.trim().replace(/\/+$/, '')
  const normalizedPublic = rawPublic.startsWith('https://') ? rawPublic : ''
  const enabled = Boolean(baseEndpoint && bucket && accessKeyId && secretAccessKey)
  const knownKeys = new Set()
  const knownMods = new Set()
  const region = inferRegion(baseEndpoint, explicitRegion)
  const service = 's3'
  let indexed = false

  function markKnown(key) {
    if (!/^[1-9]\d{0,9}-[1-9]\d{0,9}$/.test(key)) return
    knownKeys.add(key)
    knownMods.add(key.split('-')[0])
  }

  function signRequest(method, objectPath, { query = new URLSearchParams(), extraHeaders = {}, payloadHash = (method === 'GET' || method === 'HEAD') ? emptyHash : 'UNSIGNED-PAYLOAD' } = {}) {
    const url = new URL(baseEndpoint + objectPath)
    const queryString = canonicalQuery(query)
    if (queryString) url.search = queryString
    const now = new Date()
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '')
    const dateStamp = amzDate.slice(0, 8)
    const canonicalHeaders = [
      'host:' + url.host,
      'x-amz-content-sha256:' + payloadHash,
      'x-amz-date:' + amzDate
    ].join('\n') + '\n'
    const signedHeaders = 'host;x-amz-content-sha256;x-amz-date'
    const canonical = [
      method,
      canonicalPath(objectPath),
      queryString,
      canonicalHeaders,
      signedHeaders,
      payloadHash
    ].join('\n')
    const scope = `${dateStamp}/${region}/${service}/aws4_request`
    const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonical)].join('\n')
    const signature = createHmac('sha256', signingKey(secretAccessKey, dateStamp, region, service))
      .update(stringToSign)
      .digest('hex')
    return {
      url,
      headers: {
        ...extraHeaders,
        'x-amz-content-sha256': payloadHash,
        'x-amz-date': amzDate,
        Authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`
      }
    }
  }

  function objectPath(key) {
    return '/' + bucket + '/' + key
  }

  function publicFileUrl(packKey, index) {
    return normalizedPublic ? `${normalizedPublic}/packs/${packKey}/${index}` : ''
  }

  function presignGet(packKey, index, expiresSec = 3600) {
    if (!enabled) return ''
    const objectKey = `packs/${packKey}/${index}`
    const path = objectPath(objectKey)
    const now = new Date()
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '')
    const dateStamp = amzDate.slice(0, 8)
    const scope = `${dateStamp}/${region}/${service}/aws4_request`
    const url = new URL(baseEndpoint + path)
    const query = new URLSearchParams({
      'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
      'X-Amz-Credential': `${accessKeyId}/${scope}`,
      'X-Amz-Date': amzDate,
      'X-Amz-Expires': String(expiresSec),
      'X-Amz-SignedHeaders': 'host'
    })
    const queryString = canonicalQuery(query)
    const canonical = [
      'GET',
      canonicalPath(path),
      queryString,
      'host:' + url.host + '\n',
      'host',
      'UNSIGNED-PAYLOAD'
    ].join('\n')
    const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonical)].join('\n')
    const signature = createHmac('sha256', signingKey(secretAccessKey, dateStamp, region, service))
      .update(stringToSign)
      .digest('hex')
    url.search = queryString + '&X-Amz-Signature=' + signature
    return url.toString()
  }

  function directFileUrl(packKey, index) {
    if (normalizedPublic) return publicFileUrl(packKey, index)
    if (direct && enabled) return presignGet(packKey, index)
    return ''
  }

  async function refreshIndex() {
    if (!enabled || indexed) return
    indexed = true
    try {
      let continuation = ''
      for (let page = 0; page < 20; page++) {
        const query = new URLSearchParams({ 'list-type': '2', prefix: 'packs/' })
        if (continuation) query.set('continuation-token', continuation)
        const { url, headers } = signRequest('GET', '/' + bucket, { query })
        const response = await fetcher(url, { headers, signal: AbortSignal.timeout(10000) })
        if (!response.ok) {
          console.error('R2 index scan failed:', await readErrorDetail(response), `(endpoint=${baseEndpoint}, region=${region}, bucket=${bucket})`)
          return
        }
        const xml = await response.text()
        for (const match of xml.matchAll(/<Key>packs\/([1-9]\d{0,9}-[1-9]\d{0,9})\/manifest\.json<\/Key>/g)) {
          markKnown(match[1])
        }
        const next = /<NextContinuationToken>([^<]+)<\/NextContinuationToken>/.exec(xml)?.[1]
        if (!next || !/<IsTruncated>true<\/IsTruncated>/.test(xml)) break
        continuation = next
      }
    } catch (error) {
      indexed = false
      console.error('R2 index scan failed:', error.message)
    }
  }

  async function getManifest(packKey) {
    if (!enabled) return null
    const { url, headers } = signRequest('GET', objectPath(`packs/${packKey}/manifest.json`))
    const response = await fetcher(url, { headers, signal: AbortSignal.timeout(10000) })
    if (response.status === 404) return null
    if (!response.ok) {
      const detail = await readErrorDetail(response)
      throw Object.assign(new Error(`Could not read pack cache from object storage (${detail}).`), { status: 502 })
    }
    const manifest = await response.json()
    markKnown(packKey)
    if ((normalizedPublic || direct) && Array.isArray(manifest.files)) {
      manifest.files = manifest.files.map(file => ({
        ...file,
        url: directFileUrl(packKey, file.index)
      }))
    }
    return manifest
  }

  async function putObject(key, body, contentType, contentLength) {
    const extraHeaders = { 'Content-Type': contentType }
    if (Number.isFinite(contentLength)) extraHeaders['Content-Length'] = String(contentLength)
    const { url, headers } = signRequest('PUT', objectPath(key), { extraHeaders })
    const isStream = body && typeof body.pipe === 'function'
    const response = await fetcher(url, {
      method: 'PUT',
      headers,
      body: isStream ? Readable.toWeb(body) : body,
      ...(isStream ? { duplex: 'half' } : {}),
      signal: AbortSignal.timeout(5 * 60 * 1000)
    })
    if (!response.ok) {
      const detail = await readErrorDetail(response)
      throw new Error(`R2 PUT ${key} failed (${detail})`)
    }
  }

  async function uploadPack(entry) {
    if (!enabled) return false
    let cursor = 0
    const list = entry.files
    async function worker() {
      while (cursor < list.length) {
        const index = cursor++
        const file = list[index]
        await putObject(`packs/${entry.key}/${index}`, createReadStream(file.path), file.type, file.size)
      }
    }
    await Promise.all(Array.from({ length: Math.min(4, list.length) }, worker))
    const manifest = {
      key: entry.key,
      modId: entry.modId,
      fileId: entry.fileId,
      name: entry.name,
      totalSize: entry.size,
      source: 'r2',
      ...(entry.index ? { index: entry.index } : {}),
      files: list.map((file, index) => ({
        index, name: file.name, size: file.size, type: file.type
      }))
    }
    const payload = Buffer.from(JSON.stringify(manifest))
    await putObject(`packs/${entry.key}/manifest.json`, payload, 'application/json; charset=utf-8', payload.byteLength)
    markKnown(entry.key)
    return true
  }

  async function openObject(packKey, index, rangeHeader) {
    if (!enabled) return null
    const extraHeaders = rangeHeader ? { Range: rangeHeader } : {}
    const { url, headers } = signRequest('GET', objectPath(`packs/${packKey}/${index}`), { extraHeaders })
    const response = await fetcher(url, { headers, signal: AbortSignal.timeout(60000) })
    if (response.status === 404) return null
    if (response.status === 416) {
      throw Object.assign(new Error('Requested range is not satisfiable.'), { status: 416 })
    }
    if (!response.ok || !response.body) {
      const detail = await readErrorDetail(response)
      throw Object.assign(new Error(`Could not read pack file from object storage (${detail}).`), { status: 502 })
    }
    const size = Number(response.headers.get('content-length')) || 0
    const range = response.status === 206 ? parseContentRange(response.headers.get('content-range')) : null
    return {
      type: response.headers.get('content-type') || 'application/octet-stream',
      size,
      totalSize: range?.totalSize ?? size,
      range: range ? { start: range.start, end: range.end } : null,
      stream: Readable.fromWeb(response.body)
    }
  }

  return {
    enabled,
    presignGet,
    publicUrl: normalizedPublic,
    hasPack: key => knownKeys.has(key),
    hasMod: modId => knownMods.has(modId),
    refreshIndex,
    getManifest,
    uploadPack,
    openObject
  }
}
