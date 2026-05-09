/**
 * End-to-end test for CLI authentication against a running local Codebuff web server.
 *
 * Prerequisites:
 *   - PostgreSQL running (docker compose up db)
 *   - Web app running on localhost:4242 (bun --cwd web run dev)
 *   - Environment vars set (NEXT_PUBLIC_CODEBUFF_APP_URL, etc.)
 *
 * Run with:
 *   NEXT_PUBLIC_CB_ENVIRONMENT=dev \
 *   NEXT_PUBLIC_CODEBUFF_APP_URL=http://localhost:4242 \
 *   NEXT_PUBLIC_SUPPORT_EMAIL=support@example.com \
 *   NEXT_PUBLIC_POSTHOG_API_KEY=phc_placeholder \
 *   NEXT_PUBLIC_POSTHOG_HOST_URL=https://us.i.posthog.com \
 *   NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY=pk_test_placeholder \
 *   NEXT_PUBLIC_STRIPE_CUSTOMER_PORTAL=https://billing.stripe.com/p/login/test_placeholder \
 *   NEXT_PUBLIC_WEB_PORT=4242 \
 *   bun test cli/src/__tests__/e2e-local-auth.test.ts
 */
import { describe, test, expect, beforeAll, afterAll } from 'bun:test'

import {
  createCodebuffApiClient,
  type CodebuffApiClient,
} from '../utils/codebuff-api'
import { generateLoginUrl, pollLoginStatus } from '../login/login-flow'
import {
  getUserCredentials,
  saveUserCredentials,
  clearUserCredentials,
  getCredentialsPath,
  getConfigDir,
  logoutUser,
  type User,
} from '../utils/auth'
import { logger } from '../utils/logger'

import fs from 'fs'
import path from 'path'
import os from 'os'

const BASE_URL =
  process.env.NEXT_PUBLIC_CODEBUFF_APP_URL || 'http://localhost:4242'
const TEST_FINGERPRINT_ID = `test-e2e-fp-${Date.now()}`

// Check if the web server is reachable
async function isServerReachable(): Promise<boolean> {
  try {
    const response = await fetch(`${BASE_URL}/api/healthz`, {
      signal: AbortSignal.timeout(5000),
    })
    return response.ok
  } catch {
    return false
  }
}

describe('CLI Authentication - E2E against local server', () => {
  let apiClient: CodebuffApiClient

  beforeAll(async () => {
    const reachable = await isServerReachable()
    if (!reachable) {
      throw new Error(
        `Web server not reachable at ${BASE_URL}. Start it with: bun --cwd web run dev`,
      )
    }
    apiClient = createCodebuffApiClient({ baseUrl: BASE_URL })
  })

  // ─── Step 1: Health Check ────────────────────────────────────────
  test('web server health check is OK', async () => {
    const response = await fetch(`${BASE_URL}/api/healthz`)
    expect(response.ok).toBe(true)
    const data = await response.json()
    expect(data.status).toBe('ok')
  })

  // ─── Step 2: Request Login Code ──────────────────────────────────
  test('generates login URL via /api/auth/cli/code', async () => {
    const result = await generateLoginUrl(
      { logger },
      { baseUrl: BASE_URL, fingerprintId: TEST_FINGERPRINT_ID },
    )

    // Should return a login URL with auth_code
    // Note: The login URL uses the server's configured NEXT_PUBLIC_CODEBUFF_APP_URL,
    // which may differ from BASE_URL (the port the server actually listens on)
    expect(result.loginUrl).toContain('/login?auth_code=')
    expect(result.loginUrl).toContain(TEST_FINGERPRINT_ID)
    expect(result.fingerprintHash).toBeTruthy()
    expect(result.expiresAt).toBeTruthy()

    // The login URL should be a valid URL
    const url = new URL(result.loginUrl)
    expect(url.searchParams.get('auth_code')).toContain(TEST_FINGERPRINT_ID)
  })

  // ─── Step 3: Poll Login Status (should return 401 before login) ──
  test('login status returns 401 before user completes browser login', async () => {
    const loginResult = await generateLoginUrl(
      { logger },
      { baseUrl: BASE_URL, fingerprintId: TEST_FINGERPRINT_ID },
    )

    const result = await pollLoginStatus(
      {
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        logger,
        apiClient,
      },
      {
        baseUrl: BASE_URL,
        fingerprintId: TEST_FINGERPRINT_ID,
        fingerprintHash: loginResult.fingerprintHash,
        expiresAt: loginResult.expiresAt,
        intervalMs: 500,
        timeoutMs: 2000,
      },
    )

    // Since no user completed browser login, should timeout
    expect(result.status).toBe('timeout')
  })

  // ─── Step 4: Invalid fingerprint hash should fail ────────────────
  test('login status with invalid hash returns 401', async () => {
    const response = await apiClient.loginStatus({
      fingerprintId: TEST_FINGERPRINT_ID,
      fingerprintHash: 'invalid_hash_12345',
      expiresAt: String(Date.now() + 3600000),
    })
    expect(response.ok).toBe(false)
    expect(response.status).toBe(401)
  })

  // ─── Step 5: Expired auth code should fail ───────────────────────
  test('login status with expired code returns 401', async () => {
    const loginResult = await generateLoginUrl(
      { logger },
      { baseUrl: BASE_URL, fingerprintId: TEST_FINGERPRINT_ID + '-expired' },
    )

    // Use an expired timestamp (in the past)
    const expiredAt = String(Date.now() - 10000)
    const response = await apiClient.loginStatus({
      fingerprintId: TEST_FINGERPRINT_ID + '-expired',
      fingerprintHash: loginResult.fingerprintHash,
      expiresAt: expiredAt,
    })
    expect(response.ok).toBe(false)
    expect(response.status).toBe(401)
  })

  // ─── Step 6: Direct API client test ──────────────────────────────
  test('API client loginCode endpoint works', async () => {
    const client = createCodebuffApiClient({ baseUrl: BASE_URL })
    const response = await client.loginCode({
      fingerprintId: 'test-direct-api',
    })

    expect(response.ok).toBe(true)
    if (response.ok) {
      expect(response.data?.loginUrl).toBeTruthy()
      expect(response.data?.fingerprintHash).toBeTruthy()
      expect(response.data?.expiresAt).toBeTruthy()
    }
  })

  // ─── Step 7: Credentials storage ─────────────────────────────────
  test('credentials can be saved and retrieved', () => {
    const testUser: User = {
      name: 'Test User',
      email: 'test@example.com',
      authToken: 'test-auth-token-123',
    }

    // Save credentials
    saveUserCredentials(testUser)

    // Retrieve them
    const retrieved = getUserCredentials()
    expect(retrieved).not.toBeNull()
    expect(retrieved?.email).toBe('test@example.com')
    expect(retrieved?.authToken).toBe('test-auth-token-123')

    // Clean up
    clearUserCredentials()
    const afterClear = getUserCredentials()
    expect(afterClear).toBeNull()
  })

  // ─── Step 8: Logout ──────────────────────────────────────────────
  test('logout clears credentials', async () => {
    const testUser: User = {
      name: 'Logout Test User',
      email: 'logout@example.com',
      authToken: 'test-logout-token',
    }

    saveUserCredentials(testUser)
    expect(getUserCredentials()).not.toBeNull()

    const result = await logoutUser()
    expect(result).toBe(true)
    expect(getUserCredentials()).toBeNull()
  })

  // ─── Step 9: Multiple login requests work ────────────────────────
  test('multiple login code requests work for same fingerprint', async () => {
    const client = createCodebuffApiClient({ baseUrl: BASE_URL })
    const fpId = 'test-multi-' + Date.now()

    // First request
    const r1 = await client.loginCode({ fingerprintId: fpId })
    expect(r1.ok).toBe(true)

    // Second request (should also work)
    const r2 = await client.loginCode({ fingerprintId: fpId })
    expect(r2.ok).toBe(true)

    // Both should return valid URLs but different hashes (different timestamps)
    if (r1.ok && r2.ok && r1.data && r2.data) {
      expect(r1.data.loginUrl).toContain(fpId)
      expect(r2.data.loginUrl).toContain(fpId)
      // Hashes should differ because they use different timestamps
      expect(r1.data.fingerprintHash).not.toBe(r2.data.fingerprintHash)
    }
  })
})
