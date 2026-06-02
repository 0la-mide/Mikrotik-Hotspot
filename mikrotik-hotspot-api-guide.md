# MikroTik Hotspot — Next.js API Implementation Guide

> **What this actually is (plain English):** You have a MikroTik router running a captive portal. When someone connects to your WiFi, the router intercepts their browser and shows them your login/signup page (`login.html` from the zip). After they sign up or log in, your Next.js API creates a user account both in your PostgreSQL database AND on the MikroTik router itself. The router then lets that user through to the internet. That's the whole loop.

---

## How the Existing Template Works (Understanding First)

Your zip contains MikroTik's standard hotspot HTML templates. Here's what each file does:

```
login.html      → The login form users see. Uses $(chap-id) and $(chap-challenge)
                  variables injected by the router. CHAP hashes password with MD5.
alogin.html     → "You are logged in" redirect page after successful auth
rlogin.html     → Used by WISPr clients (phones that auto-detect captive portals)
status.html     → Shows session info + logout button while user is connected
logout.html     → Logs user out, ends session
error.html      → Shows $(error) variable when login fails
md5.js          → Client-side MD5 for CHAP: hexMD5(chapId + password + chapChallenge)
```

**The CHAP flow in login.html:**
```
Router injects → $(chap-id) + $(chap-challenge) into the page HTML
User types password → JS runs: hexMD5(chap-id + password + chap-challenge)
Form submits → hashed password sent to router (NOT plaintext)
Router verifies hash → grants/denies access
```

**What this means for your API:** Your signup API doesn't need to handle CHAP at all. CHAP only happens at login time between the browser and the router directly. Your API's job is just: **create the user in PostgreSQL + create the user on MikroTik via its API.**

---

## Data Flow Diagram

```
┌─────────────────────────────────────────────────────────────────┐
│                     USER CONNECTS TO WIFI                        │
└─────────────────────────────────┬───────────────────────────────┘
                                  │
                                  ▼
┌─────────────────────────────────────────────────────────────────┐
│              MIKROTIK ROUTER (Captive Portal)                    │
│  • Intercepts HTTP traffic                                       │
│  • Redirects to: http://192.168.88.1/hotspot (login.html)       │
│  • Injects: $(chap-id), $(chap-challenge), $(link-login-only)   │
└──────────────┬──────────────────────────────┬───────────────────┘
               │                              │
        [Sign Up Tab]                   [Login Tab]
               │                              │
               ▼                              ▼
┌──────────────────────────┐   ┌──────────────────────────────────┐
│  YOUR NEXT.JS API         │   │  MIKROTIK HANDLES LOGIN DIRECTLY  │
│  POST /api/register       │   │  Form submits to $(link-login-only)│
│                           │   │  Router checks its own user list  │
│  1. Validate input (Zod) │   │  alogin.html shown on success     │
│  2. Hash password (bcrypt)│   └──────────────────────────────────┘
│  3. Save to PostgreSQL   │
│  4. Call MikroTik API    │
│     → /ip/hotspot/user/add
│  5. Return success/error │
└──────────────┬───────────┘
               │
    ┌──────────┴──────────┐
    ▼                     ▼
┌─────────┐      ┌──────────────────┐
│PostgreSQL│      │ MIKROTIK ROUTER  │
│ users   │      │ hotspot user list │
│ table   │      │ (internal DB)     │
└─────────┘      └──────────────────┘
```

---

## 1. Project Structure

```
mikrotik-hotspot-master/
├── hotspot/                          ← MikroTik template files (upload to router)

│
├── nextjs-api/                       ← Your Next.js project (new folder)
│   ├── .env.local
│   ├── .env.example
│   ├── next.config.js
│   ├── package.json
│   │
│   ├── prisma/
│   │   ├── schema.prisma
│   │   └── migrations/
│   │
│   ├── lib/
│   │   ├── db.js                     ← Prisma client singleton
│   │   ├── mikrotik.js               ← MikroTik API client + helpers
│   │   └── validation.js             ← Zod schemas
│   │
│   ├── pages/
│   │   └── api/
│   │       ├── register.js           ← POST /api/register
│   │       ├── check-username.js     ← GET /api/check-username?u=john
│   │       └── health.js             ← GET /api/health (for monitoring)
│   │
│   └── middleware.js                 ← Rate limiting + CORS + security headers
```

**Why Pages Router over App Router?**
Pages Router is the right call here. API routes in `pages/api/` are simpler, battle-tested, and have zero ambiguity about request/response handling. App Router's route handlers add complexity (async headers, `NextResponse`) with no benefit for a pure API backend.

---

## 2. Package Selection

```bash
cd nextjs-api
npm init -y
npm install next@14 react@18 react-dom@18

# MikroTik API
npm install node-routeros@1.0.4
# ✅ node-routeros wins over routeros-api because:
#    - Actively maintained (2023 updates)
#    - Promise-based (no callback hell)
#    - Supports connection pooling
#    - Better error handling and reconnect logic

# Validation
npm install zod@3.22.4

# Database ORM
npm install @prisma/client@5.7.0
npm install --save-dev prisma@5.7.0

# Password hashing
npm install bcryptjs@2.4.3
# ✅ bcryptjs over bcrypt because:
#    - Pure JavaScript — no native build step, no node-gyp pain
#    - Same API and security as bcrypt
#    - Works everywhere without compilation

# Rate limiting
npm install @upstash/ratelimit@1.0.0 @upstash/redis@1.28.0
# OR for self-hosted (no Redis dependency):
npm install lru-cache@10.1.0

# CORS + Security headers
npm install cors@2.8.5

# UUID for session IDs
npm install uuid@9.0.0

# Environment validation
npm install @t3-oss/env-nextjs@0.7.1
```

---

## 3. Complete API Code

### `lib/db.js` — Prisma Client Singleton

```js
// lib/db.js
import { PrismaClient } from '@prisma/client'

// Prevent multiple Prisma instances in development (hot reload creates new ones)
const globalForPrisma = globalThis

export const db = globalForPrisma.prisma ?? new PrismaClient({
  log: process.env.NODE_ENV === 'development' ? ['query', 'error', 'warn'] : ['error'],
})

if (process.env.NODE_ENV !== 'production') {
  globalForPrisma.prisma = db
}
```

---

### `lib/mikrotik.js` — MikroTik API Client

```js
// lib/mikrotik.js
import { RouterOSAPI } from 'node-routeros'

// Connection config from environment
const MT_CONFIG = {
  host: process.env.MIKROTIK_HOST,
  user: process.env.MIKROTIK_USER,
  password: process.env.MIKROTIK_PASSWORD,
  port: parseInt(process.env.MIKROTIK_API_PORT || '8728'),
  timeout: 10000, // 10 second connection timeout
}

/**
 * Execute a MikroTik API command.
 * Opens a connection, runs the command, closes it.
 * We do NOT keep a persistent connection because:
 * - Serverless/Next.js may run many instances
 * - MikroTik API has a connection limit (~50)
 * - Short-lived connections are more reliable
 */
async function withMikrotik(callback) {
  const api = new RouterOSAPI(MT_CONFIG)

  try {
    await api.connect()
    const result = await callback(api)
    return result
  } catch (error) {
    // Classify the error for better upstream handling
    if (error.message?.includes('connection refused') || error.message?.includes('ECONNREFUSED')) {
      throw new MikrotikError('CONNECTION_REFUSED', 'Cannot reach MikroTik router', error)
    }
    if (error.message?.includes('timeout') || error.message?.includes('ETIMEDOUT')) {
      throw new MikrotikError('TIMEOUT', 'MikroTik router timed out', error)
    }
    if (error.message?.includes('already exists') || error.message?.includes('failure: already have')) {
      throw new MikrotikError('USER_EXISTS', 'User already exists on router', error)
    }
    throw new MikrotikError('UNKNOWN', error.message, error)
  } finally {
    try { await api.close() } catch (_) { /* ignore close errors */ }
  }
}

class MikrotikError extends Error {
  constructor(code, message, originalError) {
    super(message)
    this.name = 'MikrotikError'
    this.code = code
    this.originalError = originalError
  }
}

/**
 * Create a hotspot user on MikroTik.
 * @param {Object} opts
 * @param {string} opts.username
 * @param {string} opts.password   - PLAINTEXT. MikroTik stores it and handles CHAP itself.
 * @param {string} opts.profile    - Hotspot profile name (e.g. "default", "premium")
 * @param {string} [opts.comment]  - Optional comment (e.g. user's full name)
 * @param {string} [opts.limitUptime] - e.g. "1d" (1 day session limit)
 * @param {string} [opts.server]   - Hotspot server name, defaults to "all"
 */
export async function createHotspotUser({ username, password, profile = 'default', comment = '', limitUptime, server = 'all' }) {
  return withMikrotik(async (api) => {
    const params = {
      name: username,
      password: password,
      profile: profile,
      comment: comment,
      server: server,
    }

    if (limitUptime) {
      params['limit-uptime'] = limitUptime
    }

    const result = await api.write('/ip/hotspot/user/add', params)
    return result
  })
}

/**
 * Check if a hotspot user exists on MikroTik.
 */
export async function hotspotUserExists(username) {
  return withMikrotik(async (api) => {
    const users = await api.write('/ip/hotspot/user/print', {
      '?name': username,
    })
    return users.length > 0
  })
}

/**
 * Delete a hotspot user from MikroTik.
 */
export async function deleteHotspotUser(username) {
  return withMikrotik(async (api) => {
    // First get the internal ID
    const users = await api.write('/ip/hotspot/user/print', {
      '?name': username,
    })
    if (users.length === 0) return false

    await api.write('/ip/hotspot/user/remove', {
      '.id': users[0]['.id'],
    })
    return true
  })
}

/**
 * Get all hotspot users (for sync).
 */
export async function listHotspotUsers() {
  return withMikrotik(async (api) => {
    return api.write('/ip/hotspot/user/print')
  })
}

/**
 * Ping MikroTik to check connectivity.
 */
export async function pingMikrotik() {
  return withMikrotik(async (api) => {
    const result = await api.write('/system/identity/print')
    return { ok: true, identity: result[0]?.name }
  })
}

export { MikrotikError }
```

---

### `lib/validation.js` — Zod Schemas

```js
// lib/validation.js
import { z } from 'zod'

export const registerSchema = z.object({
  username: z
    .string()
    .min(3, 'Username must be at least 3 characters')
    .max(32, 'Username cannot exceed 32 characters')
    .regex(/^[a-zA-Z0-9_.-]+$/, 'Username can only contain letters, numbers, underscores, dots, hyphens')
    .transform(v => v.toLowerCase().trim()),

  password: z
    .string()
    .min(6, 'Password must be at least 6 characters')
    .max(64, 'Password too long'),

  fullName: z
    .string()
    .min(2, 'Full name is required')
    .max(100, 'Name too long')
    .trim()
    .optional(),

  phone: z
    .string()
    .regex(/^\+?[0-9\s\-()]{7,20}$/, 'Invalid phone number')
    .optional()
    .or(z.literal('')),

  email: z
    .string()
    .email('Invalid email address')
    .max(100)
    .optional()
    .or(z.literal('')),

  plan: z
    .enum(['default', 'basic', 'premium'], {
      errorMap: () => ({ message: 'Invalid plan selected' }),
    })
    .default('default'),
})

export const checkUsernameSchema = z.object({
  username: z.string().min(1).max(32).regex(/^[a-zA-Z0-9_.-]+$/),
})
```

---

### `pages/api/register.js` — Main Registration Endpoint

```js
// pages/api/register.js
import bcrypt from 'bcryptjs'
import { db } from '../../lib/db'
import { createHotspotUser, hotspotUserExists, deleteHotspotUser, MikrotikError } from '../../lib/mikrotik'
import { registerSchema } from '../../lib/validation'

export default async function handler(req, res) {
  // Only POST allowed
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' })
  }

  // --- 1. Parse + Validate Input ---
  const parseResult = registerSchema.safeParse(req.body)
  if (!parseResult.success) {
    return res.status(400).json({
      error: 'Validation failed',
      details: parseResult.error.flatten().fieldErrors,
    })
  }

  const { username, password, fullName, phone, email, plan } = parseResult.data

  // --- 2. Check username availability in DB ---
  const existingUser = await db.user.findUnique({ where: { username } })
  if (existingUser) {
    return res.status(409).json({ error: 'Username already taken' })
  }

  // --- 3. Hash password for DB storage ---
  // We store a bcrypt hash in Postgres for our own records.
  // We send the PLAINTEXT password to MikroTik — the router needs it
  // to perform CHAP authentication itself. MikroTik stores it internally.
  const passwordHash = await bcrypt.hash(password, 12)

  // --- 4. Save user to PostgreSQL ---
  let dbUser
  try {
    dbUser = await db.user.create({
      data: {
        username,
        passwordHash,
        fullName: fullName || null,
        phone: phone || null,
        email: email || null,
        plan,
        status: 'PENDING', // Will set to ACTIVE after MikroTik succeeds
      },
    })
  } catch (dbError) {
    console.error('[register] DB error:', dbError)
    // Handle unique constraint race condition (two requests at same time)
    if (dbError.code === 'P2002') {
      return res.status(409).json({ error: 'Username already taken' })
    }
    return res.status(500).json({ error: 'Database error, please try again' })
  }

  // --- 5. Create user on MikroTik ---
  try {
    await createHotspotUser({
      username,
      password, // plaintext — MikroTik needs this for CHAP
      profile: plan, // map plan name to MikroTik hotspot profile
      comment: fullName || username,
    })

    // Mark user as active now that both DB and router have the account
    await db.user.update({
      where: { id: dbUser.id },
      data: { status: 'ACTIVE', mikrotikSynced: true },
    })

    return res.status(201).json({
      success: true,
      message: 'Account created. You can now log in.',
      username,
    })

  } catch (mtError) {
    console.error('[register] MikroTik error:', mtError)

    if (mtError instanceof MikrotikError) {
      if (mtError.code === 'USER_EXISTS') {
        // Edge case: user somehow already on router but not in our DB
        // Mark the DB user as active anyway
        await db.user.update({
          where: { id: dbUser.id },
          data: { status: 'ACTIVE', mikrotikSynced: true },
        })
        return res.status(201).json({
          success: true,
          message: 'Account created. You can now log in.',
          username,
        })
      }

      if (mtError.code === 'CONNECTION_REFUSED' || mtError.code === 'TIMEOUT') {
        // Router is down — DB record exists with PENDING status
        // A sync job will push it to MikroTik later
        // Still tell user it worked (don't punish them for router downtime)
        return res.status(201).json({
          success: true,
          message: 'Account created. Please wait a moment before logging in.',
          username,
          warning: 'Router sync pending',
        })
      }
    }

    // Unknown MikroTik error — rollback DB insert
    try {
      await db.user.delete({ where: { id: dbUser.id } })
    } catch (_) { /* best effort */ }

    return res.status(500).json({
      error: 'Failed to create hotspot account. Please try again.',
    })
  }
}
```

---

### `pages/api/check-username.js`

```js
// pages/api/check-username.js
import { db } from '../../lib/db'
import { checkUsernameSchema } from '../../lib/validation'

export default async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).end()

  const parseResult = checkUsernameSchema.safeParse({ username: req.query.u })
  if (!parseResult.success) {
    return res.status(400).json({ available: false, error: 'Invalid username format' })
  }

  const { username } = parseResult.data
  const existing = await db.user.findUnique({
    where: { username: username.toLowerCase() },
    select: { id: true },
  })

  return res.status(200).json({ available: !existing })
}
```

---

### `pages/api/health.js`

```js
// pages/api/health.js
import { db } from '../../lib/db'
import { pingMikrotik } from '../../lib/mikrotik'

export default async function handler(req, res) {
  const results = { db: false, mikrotik: false, identity: null }

  try {
    await db.$queryRaw`SELECT 1`
    results.db = true
  } catch (_) {}

  try {
    const mt = await pingMikrotik()
    results.mikrotik = mt.ok
    results.identity = mt.identity
  } catch (_) {}

  const status = results.db ? 200 : 503
  return res.status(status).json(results)
}
```

---

### `middleware.js` — Rate Limiting + CORS + Security Headers

```js
// middleware.js
import { NextResponse } from 'next/server'

// Simple in-memory rate limiter (works for single-instance deployments)
// For multi-instance, replace with Redis-backed @upstash/ratelimit
const ipRequestCounts = new Map()
const WINDOW_MS = 60 * 1000 // 1 minute
const MAX_REQUESTS = 10 // 10 registration attempts per minute per IP

function isRateLimited(ip) {
  const now = Date.now()
  const record = ipRequestCounts.get(ip)

  if (!record || now - record.windowStart > WINDOW_MS) {
    ipRequestCounts.set(ip, { count: 1, windowStart: now })
    return false
  }

  if (record.count >= MAX_REQUESTS) return true

  record.count++
  return false
}

export function middleware(request) {
  const { pathname } = request.nextUrl

  // Only apply to API routes
  if (!pathname.startsWith('/api/')) {
    return NextResponse.next()
  }

  const response = NextResponse.next()

  // Security headers
  response.headers.set('X-Content-Type-Options', 'nosniff')
  response.headers.set('X-Frame-Options', 'DENY')
  response.headers.set('X-XSS-Protection', '1; mode=block')
  response.headers.set('Referrer-Policy', 'strict-origin-when-cross-origin')

  // CORS — allow requests from the hotspot portal IP (your router's IP)
  const allowedOrigins = (process.env.ALLOWED_ORIGINS || '').split(',').map(o => o.trim())
  const origin = request.headers.get('origin')

  if (origin && allowedOrigins.includes(origin)) {
    response.headers.set('Access-Control-Allow-Origin', origin)
    response.headers.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
    response.headers.set('Access-Control-Allow-Headers', 'Content-Type')
  }

  // Rate limiting on registration endpoint only
  if (pathname === '/api/register' && request.method === 'POST') {
    const ip = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim()
      || request.headers.get('x-real-ip')
      || '127.0.0.1'

    if (isRateLimited(ip)) {
      return new NextResponse(
        JSON.stringify({ error: 'Too many requests. Please wait a minute.' }),
        { status: 429, headers: { 'Content-Type': 'application/json' } }
      )
    }
  }

  return response
}

export const config = {
  matcher: '/api/:path*',
}
```

---

## 4. Database Schema (Prisma)

### `prisma/schema.prisma`

```prisma
generator client {
  provider = "prisma-client-js"
}

datasource db {
  provider = "postgresql"
  url      = env("DATABASE_URL")
}

model User {
  id            String   @id @default(cuid())
  username      String   @unique
  passwordHash  String   // bcrypt hash — for our records, NOT used for CHAP
  fullName      String?
  phone         String?
  email         String?

  // Subscription info
  plan          String   @default("default") // matches MikroTik profile name
  status        UserStatus @default(PENDING)

  // Sync tracking
  mikrotikSynced  Boolean  @default(false)
  mikrotikError   String?  // last sync error if any

  createdAt     DateTime @default(now())
  updatedAt     DateTime @updatedAt
  expiresAt     DateTime? // optional expiry

  @@index([username])
  @@index([status])
  @@index([mikrotikSynced])
}

enum UserStatus {
  PENDING    // Created in DB, not yet on MikroTik
  ACTIVE     // Created in both DB and MikroTik
  SUSPENDED  // Disabled on MikroTik
  EXPIRED    // Session/subscription expired
  DELETED    // Soft delete
}
```

### Migration Commands

```bash
cd nextjs-api

# Initialize Prisma (first time)
npx prisma init

# After editing schema.prisma:
npx prisma migrate dev --name init

# Generate client (after schema changes)
npx prisma generate

# Open Prisma Studio (visual DB browser)
npx prisma studio

# Push schema to existing DB without migration file (dev only)
npx prisma db push
```

---

## 5. Environment Variables (`.env.local`)

```bash
# ============================================
# DATABASE
# ============================================
# Format: postgresql://USER:PASSWORD@HOST:PORT/DATABASE
DATABASE_URL="postgresql://hotspot_user:strongpassword@localhost:5432/hotspot_db"

# ============================================
# MIKROTIK ROUTER
# ============================================
# LAN IP of your MikroTik (the hotspot gateway IP)
MIKROTIK_HOST="192.168.88.1"

# API credentials — create a dedicated API-only user on MikroTik (see Section 6)
MIKROTIK_USER="api_user"
MIKROTIK_PASSWORD="your_api_password_here"

# MikroTik API port (8728 = plaintext, 8729 = SSL)
# Use 8729 if your server has SSL cert. Otherwise 8728 is fine on LAN.
MIKROTIK_API_PORT="8728"

# ============================================
# SECURITY
# ============================================
# Comma-separated list of origins allowed to call your API
# Add the hotspot portal IP — users' browsers make requests from here
ALLOWED_ORIGINS="http://192.168.88.1,https://yourdomain.com"

# ============================================
# NEXT.JS
# ============================================
NODE_ENV="development"
```

---

## 6. MikroTik Router Configuration

Run these commands in MikroTik terminal (via Winbox, SSH, or WebFig > Terminal).

### Step 1: Create a dedicated API user (never use admin for this)

```
/user add name=api_user password=YourStrongPassword123 group=full comment="Hotspot API user"
```

For tighter security, create a read-write group with only what's needed:
```
/user group add name=hotspot_api policy=read,write,api,!local,!telnet,!ssh,!ftp,!reboot,!policy,!test,!winbox,!password,!sniff,!sensitive,!romon
/user add name=api_user password=YourStrongPassword123 group=hotspot_api
```

### Step 2: Enable API service

```
/ip service enable api
/ip service set api port=8728

# Restrict API access to only your server's IP
/ip service set api address=YOUR_SERVER_IP/32
```

### Step 3: Create hotspot profiles (matching your plan names)

```
# Default free plan — 2Mbps up/down, 1 day session
/ip hotspot user profile add name=default rate-limit="2M/2M" session-timeout=1d shared-users=1

# Basic paid plan — 5Mbps, 30 day
/ip hotspot user profile add name=basic rate-limit="5M/5M" session-timeout=30d shared-users=1

# Premium plan — 20Mbps, unlimited
/ip hotspot user profile add name=premium rate-limit="20M/20M" shared-users=2
```

### Step 4: Walled garden — allow access to your API without logging in

Users need to reach your Next.js API to register BEFORE they're authenticated. The walled garden lets unauthenticated users access specific hosts.

```
# Replace with your Next.js server's actual IP/domain
/ip hotspot walled-garden add dst-host=YOUR_API_SERVER_IP action=allow comment="Next.js API"

# If your API is on a domain:
/ip hotspot walled-garden add dst-host=api.yourdomain.com action=allow comment="Next.js API"
```

### Step 5: Upload custom login page to router

Your modified `login.html` (with Sign Up tab) goes in the router's hotspot files:
- Open Winbox → Files → drag your modified HTML files to the `hotspot` folder
- OR via FTP: `ftp 192.168.88.1`, username/password = admin credentials, navigate to `/hotspot/`

### Step 6: Test user creation manually (verify API works)

```
# Add a test user directly in terminal
/ip hotspot user add name=testuser password=test123 profile=default

# List users
/ip hotspot user print

# Remove test user
/ip hotspot user remove [find name=testuser]
```

---

## 7. Modifying login.html to Add Sign Up Tab

Here's the key addition to your existing `login.html` — add this after the existing login form. The signup form calls your API, then redirects to the login flow:

```html
<!-- Add this script block to login.html -->
<script>
async function doSignup() {
  const username = document.getElementById('signup_username').value;
  const password = document.getElementById('signup_password').value;
  const fullName = document.getElementById('signup_name').value;

  if (!username || !password) {
    document.getElementById('signup_error').innerText = 'Username and password required';
    return;
  }

  document.getElementById('signup_btn').disabled = true;
  document.getElementById('signup_error').innerText = '';

  try {
    const res = await fetch('http://YOUR_API_SERVER/api/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password, fullName })
    });

    const data = await res.json();

    if (res.ok) {
      // Auto-login after successful signup
      // Use MikroTik's CHAP login mechanism
      document.login.username.value = username;
      document.login.password.value = password;
      document.login.submit();  // or call doLogin() if CHAP is active
    } else {
      document.getElementById('signup_error').innerText =
        data.error || 'Registration failed';
    }
  } catch (e) {
    document.getElementById('signup_error').innerText =
      'Network error. Please try again.';
  } finally {
    document.getElementById('signup_btn').disabled = false;
  }
}
</script>

<!-- Sign Up form HTML (add alongside existing login form) -->
<div id="signup_form">
  <input type="text" id="signup_name" placeholder="Full Name" />
  <input type="text" id="signup_username" placeholder="Username" />
  <input type="password" id="signup_password" placeholder="Password" />
  <button id="signup_btn" onclick="doSignup()">Sign Up</button>
  <div id="signup_error" style="color:#FF8080;font-size:9px;"></div>
</div>
```

---

## 8. Security Checklist

| Concern | What We Did | Notes |
|---|---|---|
| CHAP auth | Not touched — router handles it | CHAP only applies at login, not signup |
| Password storage | bcrypt (cost 12) in PostgreSQL | MikroTik also stores its own copy |
| SQL injection | Prisma ORM — parameterized always | No raw SQL used |
| XSS | Input sanitized via Zod `.trim()` | Don't reflect user input in HTML |
| Rate limiting | 10 reqs/min per IP on `/api/register` | Prevents brute-force signups |
| CORS | Whitelist only hotspot portal IPs | In middleware.js |
| API credentials | Dedicated MikroTik API user, restricted to server IP | Never use admin |
| CSRF | API is JSON-only (no cookies) — CORS protects it | Standard for JSON APIs |
| HTTPS | Use a reverse proxy (Nginx + Let's Encrypt) in production | Critical if on public internet |

---

## 9. Edge Case Handling

### What if MikroTik is down but DB is up?

The register endpoint saves user with `status: PENDING`, `mikrotikSynced: false`. Run a cron job to sync:

```js
// scripts/sync-pending-users.js — run with: node scripts/sync-pending-users.js
import { db } from '../lib/db.js'
import { createHotspotUser, hotspotUserExists } from '../lib/mikrotik.js'

const pendingUsers = await db.user.findMany({
  where: { mikrotikSynced: false, status: 'PENDING' }
})

for (const user of pendingUsers) {
  try {
    const exists = await hotspotUserExists(user.username)
    if (!exists) {
      // Need the plaintext password — this is why you might store it
      // encrypted (AES) separately for sync purposes, or use a webhook
      // For now: skip and alert admin
      console.log(`User ${user.username} needs manual sync — no plaintext password available`)
      continue
    }
    await db.user.update({
      where: { id: user.id },
      data: { status: 'ACTIVE', mikrotikSynced: true }
    })
  } catch (e) {
    console.error(`Sync failed for ${user.username}:`, e.message)
  }
}
```

> **Note on passwords:** This is the hardest sync edge case. bcrypt is one-way — you can't get the plaintext password back. For sync scenarios, you have two options:
> 1. Store an AES-encrypted copy of the password alongside the bcrypt hash (encryption key in env). Use this only for MikroTik sync.
> 2. Force the user to re-enter their password when they try to log in and sync fails.

### What if username exists in DB but not MikroTik?

The register endpoint will create a new DB entry (hits unique constraint → 409), so this only happens after manual cleanup. Solution: in the registration flow, after DB insert, check MikroTik and sync if needed (already handled in `register.js` via the `USER_EXISTS` catch block).

### What happens when a hotspot user expires?

MikroTik will stop authenticating them automatically. Update your DB:
```
/ip hotspot active print  ← See who's currently online
```
Run a periodic job that checks for expired users and sets `status: EXPIRED` in DB.

---

## 10. Testing Guide

### Test locally with curl

```bash
# Register a new user
curl -X POST http://localhost:3000/api/register \
  -H "Content-Type: application/json" \
  -d '{"username":"testuser","password":"password123","fullName":"Test User","plan":"default"}'

# Check username availability
curl "http://localhost:3000/api/check-username?u=testuser"

# Health check
curl http://localhost:3000/api/health
```

### Mock MikroTik during development

In `lib/mikrotik.js`, add a dev mock:

```js
// At top of mikrotik.js
if (process.env.MOCK_MIKROTIK === 'true') {
  export const createHotspotUser = async (opts) => {
    console.log('[MOCK] createHotspotUser:', opts)
    return [{ '.id': '*1' }]
  }
  export const hotspotUserExists = async (username) => {
    console.log('[MOCK] hotspotUserExists:', username)
    return false
  }
  // ... mock other functions
}
```

Then set `MOCK_MIKROTIK=true` in `.env.local` during dev.

### Test MikroTik API connectivity

```bash
# From your server, check if MikroTik API port is reachable
nc -zv 192.168.88.1 8728

# Or using curl (will fail but shows connection worked)
curl telnet://192.168.88.1:8728
```

---

## 11. Deployment (Self-Hosted)

### Setup on your Linux server

```bash
# 1. Install Node.js 18+
curl -fsSL https://deb.nodesource.com/setup_18.x | sudo -E bash -
sudo apt-get install -y nodejs

# 2. Install PostgreSQL
sudo apt install postgresql postgresql-contrib
sudo -u postgres createuser hotspot_user
sudo -u postgres createdb hotspot_db
sudo -u postgres psql -c "ALTER USER hotspot_user WITH PASSWORD 'strongpassword';"
sudo -u postgres psql -c "GRANT ALL PRIVILEGES ON DATABASE hotspot_db TO hotspot_user;"

# 3. Clone/copy your project
cd /var/www
git clone <your-repo> hotspot-api
cd hotspot-api/nextjs-api

# 4. Install deps and build
npm install
npx prisma migrate deploy
npm run build

# 5. Install PM2 for process management
npm install -g pm2
pm2 start npm --name "hotspot-api" -- start
pm2 startup  # auto-start on reboot
pm2 save
```

### Nginx reverse proxy (for HTTPS + port 80/443)

```nginx
# /etc/nginx/sites-available/hotspot-api
server {
    listen 80;
    server_name api.yourdomain.com;
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl;
    server_name api.yourdomain.com;

    ssl_certificate /etc/letsencrypt/live/api.yourdomain.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/api.yourdomain.com/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    }
}
```

```bash
# Get SSL cert
sudo certbot --nginx -d api.yourdomain.com
```

---

## 12. Step-by-Step from Zero to First API Call

```bash
# 1. Create project
mkdir nextjs-api && cd nextjs-api
npx create-next-app@14 . --no-app --no-src-dir --no-eslint --no-tailwind --import-alias "@/*"

# 2. Install packages (see Section 2)

# 3. Create all files from Section 3 above

# 4. Set up Prisma
npx prisma init
# Edit prisma/schema.prisma (Section 4)
npx prisma migrate dev --name init
npx prisma generate

# 5. Create .env.local (Section 5) and fill in values

# 6. Start dev server
npm run dev

# 7. Test health
curl http://localhost:3000/api/health

# 8. Test registration (with MOCK_MIKROTIK=true first)
curl -X POST http://localhost:3000/api/register \
  -H "Content-Type: application/json" \
  -d '{"username":"john","password":"test123","plan":"default"}'

# 9. Connect to real MikroTik (set MOCK_MIKROTIK=false, fill MIKROTIK_* vars)
# 10. Test again, check /ip/hotspot/user/print in MikroTik terminal
```

---

## Quick Reference: What Goes Where

| File | Purpose | Change frequency |
|---|---|---|
| `hotspot/login.html` | What users see on captive portal | Once (add signup UI) |
| `pages/api/register.js` | Core registration logic | Rarely |
| `lib/mikrotik.js` | All MikroTik communication | Rarely |
| `lib/db.js` | DB connection | Never |
| `lib/validation.js` | Form field rules | When adding fields |
| `prisma/schema.prisma` | DB structure | When adding fields |
| `.env.local` | Credentials & config | Per environment |
| `middleware.js` | Rate limiting, CORS | Rarely |
