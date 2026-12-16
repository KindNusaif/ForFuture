import http from 'node:http'
import { createClient } from '@supabase/supabase-js'

const PORT = Number(process.env.PORT || 8080)
const SUPABASE_URL = process.env.SUPABASE_URL
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY

const allowedOrigins = new Set(
  (process.env.ALLOWED_ORIGINS || 'http://localhost:5173,http://localhost:5175')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean),
)

const SUBMISSIONS_TABLE = 'volunteer_participation_submissions'
const ACHIEVEMENTS_TABLE = 'impact_passport_achievements'

const SUBMISSION_FIELDS =
  'id, post_id, participant_user_id, participant_note, status, submitted_at, reviewed_at, reviewed_by, reviewer_note'

const ACHIEVEMENT_FIELDS =
  'id, submission_id, participant_user_id, post_id, organizer_user_id, verified_by, verified_at, created_at'

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function send(res, status, payload, origin, extraHeaders = {}) {
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  }

  if (origin && allowedOrigins.has(origin)) {
    headers['Access-Control-Allow-Origin'] = origin
    headers['Vary'] = 'Origin'
    headers['Access-Control-Allow-Headers'] = 'Authorization, Content-Type'
    headers['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS'
  }

  res.writeHead(status, headers)
  res.end(JSON.stringify(payload))
}

function methodNotAllowed(res, origin, allowedMethods) {
  return send(
    res,
    405,
    { error: 'Method not allowed.' },
    origin,
    { Allow: allowedMethods.join(', ') },
  )
}

async function readJson(req) {
  let body = ''

  for await (const chunk of req) {
    body += chunk.toString()

    if (Buffer.byteLength(body, 'utf8') > 16_384) {
      const error = new Error('Request body is too large.')
      error.status = 413
      throw error
    }
  }

  let parsed

  try {
    parsed = body ? JSON.parse(body) : {}
  } catch {
    const error = new Error('Invalid JSON request body.')
    error.status = 400
    throw error
  }

  if (
    parsed === null ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed)
  ) {
    const error = new Error('The JSON request body must be an object.')
    error.status = 400
    throw error
  }

  return parsed
}

function getBearerToken(req) {
  const authorization = req.headers.authorization || ''
  const match = authorization.match(/^Bearer\s+(.+)$/i)
  return match?.[1]?.trim() || null
}

/**
 * Validate the Supabase access token and create a client that forwards
 * that same token. Supabase RLS remains responsible for data permissions.
 */
async function getAuthenticatedClient(token) {
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
    throw new Error('The API server is not configured.')
  }

  const client = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
    global: {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    },
  })

  const { data, error } = await client.auth.getUser(token)

  if (error || !data.user) {
    const authError = new Error('Your session is invalid or expired.')
    authError.status = 401
    throw authError
  }

  return { client, user: data.user }
}

async function handleRequest(req, res) {
  const origin = req.headers.origin
  const method = req.method || 'GET'
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`)
  const pathname = url.pathname

  if (origin && !allowedOrigins.has(origin)) {
    return send(res, 403, { error: 'Origin not allowed.' })
  }

  if (method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': origin || '*',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Vary': 'Origin',
    })
    return res.end()
  }

  if (pathname === '/health') {
    if (method !== 'GET') {
      return methodNotAllowed(res, origin, ['GET', 'OPTIONS'])
    }

    return send(res, 200, {
      status: 'healthy',
      service: 'forfuture-impact-passport-api',
    }, origin)
  }

  const routeMethods = [
    { path: '/api/participation/me', methods: ['GET'] },
    { path: '/api/achievements/me', methods: ['GET'] },
    { path: '/api/organizer/participation/pending', methods: ['GET'] },
    { path: '/api/participation', methods: ['POST'] },
  ]

  const knownRoute = routeMethods.find((route) => route.path === pathname)
  const isReviewRoute = /^\/api\/participation\/[^/]+\/review$/i.test(pathname)

  if (knownRoute && !knownRoute.methods.includes(method)) {
    return methodNotAllowed(res, origin, [
      ...knownRoute.methods,
      'OPTIONS',
    ])
  }

  if (isReviewRoute && method !== 'POST') {
    return methodNotAllowed(res, origin, ['POST', 'OPTIONS'])
  }

  const token = getBearerToken(req)

  if (!token) {
    return send(res, 401, { error: 'Authentication is required.' }, origin)
  }

  try {
    const { client, user } = await getAuthenticatedClient(token)

    if (method === 'GET' && pathname === '/api/participation/me') {
      const { data, error } = await client
        .from(SUBMISSIONS_TABLE)
        .select(SUBMISSION_FIELDS)
        .eq('participant_user_id', user.id)
        .order('submitted_at', { ascending: false })

      if (error) throw error

      return send(res, 200, { data: data || [] }, origin)
    }

    if (method === 'GET' && pathname === '/api/achievements/me') {
      const { data, error } = await client
        .from(ACHIEVEMENTS_TABLE)
        .select(ACHIEVEMENT_FIELDS)
        .order('verified_at', { ascending: false })

      if (error) throw error

      return send(res, 200, { data: data || [] }, origin)
    }

    if (
      method === 'GET' &&
      pathname === '/api/organizer/participation/pending'
    ) {
      const { data, error } = await client
        .from(SUBMISSIONS_TABLE)
        .select(SUBMISSION_FIELDS)
        .eq('status', 'pending')
        .order('submitted_at', { ascending: true })

      if (error) throw error

      return send(res, 200, { data: data || [] }, origin)
    }

    if (method === 'POST' && pathname === '/api/participation') {
      const body = await readJson(req)

      if (
        typeof body.post_id !== 'string' ||
        !UUID_PATTERN.test(body.post_id)
      ) {
        return send(res, 400, { error: 'A valid post_id is required.' }, origin)
      }

      if (
        body.participant_note != null &&
        (typeof body.participant_note !== 'string' ||
          body.participant_note.length > 1000)
      ) {
        return send(res, 400, {
          error: 'participant_note must be text up to 1000 characters.',
        }, origin)
      }

      const { data, error } = await client.rpc(
        'submit_volunteer_participation',
        {
          p_post_id: body.post_id,
          p_participant_note: body.participant_note?.trim() || null,
        },
      )

      if (error) throw error

      return send(res, 201, { submission_id: data }, origin)
    }

    const reviewMatch = pathname.match(
      /^\/api\/participation\/([0-9a-f-]+)\/review$/i,
    )

    if (method === 'POST' && reviewMatch) {
      const submissionId = reviewMatch[1]

      if (!UUID_PATTERN.test(submissionId)) {
        return send(res, 400, { error: 'Invalid submission ID.' }, origin)
      }

      const body = await readJson(req)

      if (!['approved', 'rejected'].includes(body.decision)) {
        return send(res, 400, {
          error: 'decision must be approved or rejected.',
        }, origin)
      }

      if (
        body.reviewer_note != null &&
        (typeof body.reviewer_note !== 'string' ||
          body.reviewer_note.length > 1000)
      ) {
        return send(res, 400, {
          error: 'reviewer_note must be text up to 1000 characters.',
        }, origin)
      }

      const { data, error } = await client.rpc(
        'review_volunteer_participation',
        {
          p_submission_id: submissionId,
          p_decision: body.decision,
          p_reviewer_note: body.reviewer_note?.trim() || null,
        },
      )

      if (error) throw error

      return send(res, 200, { result_id: data }, origin)
    }

    return send(res, 404, { error: 'Endpoint not found.' }, origin)
  } catch (error) {
    if (error.status) {
      return send(res, error.status, { error: error.message }, origin)
    }

    console.error('Impact Passport API error:', error.message || error)

    return send(res, 500, {
      error: 'The Impact Passport request could not be completed.',
    }, origin)
  }
}

const server = http.createServer((req, res) => {
  void handleRequest(req, res)
})

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Impact Passport API listening on port ${PORT}`)
})
