import { describe, expect, it } from 'vitest'
import {
  GITEA_PUSH_MIRROR_MESSAGES,
  GiteaPushMirrorError,
  pushMirrorRpcError,
  toGiteaPushMirrorError,
} from '../../src/gitea-push-mirror-contract.js'
import {
  mapPushMirrorError,
  PUSH_MIRROR_ERROR_MESSAGES,
  parseGiteaDurationSeconds,
  pushMirrorStatus,
  pushMirrorSyncTimeoutMs,
  toGiteaPushMirror,
  toRepoPushMirror,
  validatePushMirrorUrl,
} from '../../src/gitea-push-mirror-mapping.js'
import { pushMirrorStopMessage } from '../../src/gitea-push-mirror-stop.js'
import { GiteaRepoError } from '../../src/gitea-repo.js'

describe('validatePushMirrorUrl', () => {
  it('accepts http(s) with host and path and trims surrounding whitespace', () => {
    expect(validatePushMirrorUrl('https://github.com/acme/backup.git')).toEqual({
      url: 'https://github.com/acme/backup.git',
    })
    expect(validatePushMirrorUrl('  http://git.internal:3000/team/repo.git  ')).toEqual({
      url: 'http://git.internal:3000/team/repo.git',
    })
    expect(validatePushMirrorUrl('https://host/owner/repo/')).toEqual({
      url: 'https://host/owner/repo/',
    })
  })

  it('rejects ssh / git / file schemes with the scheme error', () => {
    for (const value of [
      'ssh://git@github.com/acme/backup.git',
      'git://github.com/acme/backup.git',
      'file:///srv/git/backup.git',
      'ftp://host/owner/repo.git',
    ]) {
      const result = validatePushMirrorUrl(value)
      expect('error' in result && result.error.code).toBe('gitea_push_mirror_scheme_unsupported')
      expect('error' in result && result.error.message).toBe(
        GITEA_PUSH_MIRROR_MESSAGES.schemeUnsupported,
      )
    }
  })

  it('rejects user:pass in the address and points to the input fields', () => {
    for (const value of [
      'https://user:pass@host/owner/repo.git',
      'https://user@host/owner/repo.git',
    ]) {
      const result = validatePushMirrorUrl(value)
      expect('error' in result && result.error.code).toBe('gitea_push_mirror_url_has_credentials')
      expect('error' in result && result.error.message).toBe(
        GITEA_PUSH_MIRROR_MESSAGES.urlHasCredentials,
      )
    }
  })

  it('rejects query / hash / missing host or path / malformed / empty', () => {
    for (const value of [
      '',
      '   ',
      'not-a-url',
      'https://host',
      'https://host/',
      'https://host/owner/repo.git?token=1',
      'https://host/owner/repo.git#frag',
    ]) {
      const result = validatePushMirrorUrl(value)
      expect('error' in result && result.error.code).toBe('gitea_push_mirror_url_invalid')
      expect('error' in result && result.error.message).toBe(GITEA_PUSH_MIRROR_MESSAGES.urlInvalid)
    }
  })
})

describe('parseGiteaDurationSeconds', () => {
  it('parses Go durations returned by Gitea', () => {
    expect(parseGiteaDurationSeconds('2h0m0s')).toBe(7_200)
    expect(parseGiteaDurationSeconds('10m0s')).toBe(600)
    expect(parseGiteaDurationSeconds('1h30m')).toBe(5_400)
    expect(parseGiteaDurationSeconds('1h2m3s')).toBe(3_723)
    expect(parseGiteaDurationSeconds('0')).toBe(0)
    expect(parseGiteaDurationSeconds('0s')).toBe(0)
  })

  it('returns 0 for empty / unknown / partial values instead of guessing', () => {
    expect(parseGiteaDurationSeconds('')).toBe(0)
    expect(parseGiteaDurationSeconds('8 hours')).toBe(0)
    expect(parseGiteaDurationSeconds('2h junk')).toBe(0)
    expect(parseGiteaDurationSeconds(null)).toBe(0)
    expect(parseGiteaDurationSeconds(7200)).toBe(0)
  })
})

describe('toGiteaPushMirror', () => {
  it('maps Gitea JSON and treats the zero time as never synced', () => {
    expect(
      toGiteaPushMirror({
        remote_name: 'remote_1',
        remote_address: 'https://github.com/acme/backup.git',
        interval: '2h0m0s',
        sync_on_commit: true,
        last_update: '2026-10-30T05:00:00Z',
        last_error: '',
      }),
    ).toEqual({
      remoteName: 'remote_1',
      remoteAddress: 'https://github.com/acme/backup.git',
      intervalSeconds: 7_200,
      syncOnCommit: true,
      lastUpdate: Date.parse('2026-10-30T05:00:00Z'),
      lastError: null,
    })
    expect(
      toGiteaPushMirror({
        remote_name: 'remote_2',
        remote_address: '',
        interval: '',
        sync_on_commit: false,
        last_update: '0001-01-01T00:00:00Z',
        last_error: '  ',
      }),
    ).toEqual({
      remoteName: 'remote_2',
      remoteAddress: '',
      intervalSeconds: 0,
      syncOnCommit: false,
      lastUpdate: 0,
      lastError: null,
    })
  })

  it('returns null when remote_name is missing', () => {
    expect(toGiteaPushMirror({})).toBeNull()
    expect(toGiteaPushMirror({ remote_name: '' })).toBeNull()
    expect(toGiteaPushMirror(null)).toBeNull()
  })
})

describe('pushMirrorStatus / toRepoPushMirror', () => {
  it('failed wins over pending; pending means last_update is zero', () => {
    expect(
      pushMirrorStatus({
        remoteName: 'r',
        remoteAddress: '',
        intervalSeconds: 0,
        syncOnCommit: false,
        lastUpdate: 0,
        lastError: 'boom',
      }),
    ).toBe('failed')
    expect(
      pushMirrorStatus({
        remoteName: 'r',
        remoteAddress: '',
        intervalSeconds: 0,
        syncOnCommit: false,
        lastUpdate: 0,
        lastError: null,
      }),
    ).toBe('pending')
    expect(
      pushMirrorStatus({
        remoteName: 'r',
        remoteAddress: '',
        intervalSeconds: 0,
        syncOnCommit: false,
        lastUpdate: 1,
        lastError: null,
      }),
    ).toBe('ok')
  })

  it('exposes lastAttemptAt null for never-synced and the mapped error otherwise', () => {
    const pending = toRepoPushMirror({
      remoteName: 'remote_1',
      remoteAddress: 'https://host/o/r.git',
      intervalSeconds: 7_200,
      syncOnCommit: true,
      lastUpdate: 0,
      lastError: null,
    })
    expect(pending).toEqual({
      remoteName: 'remote_1',
      url: 'https://host/o/r.git',
      intervalSeconds: 7_200,
      syncOnCommit: true,
      status: 'pending',
      lastAttemptAt: null,
      error: null,
    })

    const failed = toRepoPushMirror({
      remoteName: 'remote_2',
      remoteAddress: 'https://host/o/r.git',
      intervalSeconds: 7_200,
      syncOnCommit: true,
      lastUpdate: 123,
      lastError: 'PushRejected Error: Failed to authenticate for remote',
    })
    expect(failed.status).toBe('failed')
    expect(failed.lastAttemptAt).toBe(123)
    expect(failed.error).toMatchObject({ code: 'push_mirror_auth_failed' })
  })
})

describe('mapPushMirrorError', () => {
  const cases: Array<[string, string, string]> = [
    [
      'Failed to authenticate for remote',
      'push_mirror_auth_failed',
      PUSH_MIRROR_ERROR_MESSAGES.auth,
    ],
    [
      'Could not connect to host',
      'push_mirror_unreachable',
      PUSH_MIRROR_ERROR_MESSAGES.unreachable,
    ],
    [
      'Failed to connect to host',
      'push_mirror_unreachable',
      PUSH_MIRROR_ERROR_MESSAGES.unreachable,
    ],
    [
      'Could not resolve host: git.example.test',
      'push_mirror_unreachable',
      PUSH_MIRROR_ERROR_MESSAGES.unreachable,
    ],
    ['Connection timed out', 'push_mirror_unreachable', PUSH_MIRROR_ERROR_MESSAGES.unreachable],
    [
      'remote: error: returned error: 404',
      'push_mirror_target_missing',
      PUSH_MIRROR_ERROR_MESSAGES.targetMissing,
    ],
    [
      'Push to create is not enabled',
      'push_mirror_target_missing',
      PUSH_MIRROR_ERROR_MESSAGES.targetMissing,
    ],
    [
      'remote: error: hook declined refs/pull/1/head',
      'push_mirror_target_has_pr',
      PUSH_MIRROR_ERROR_MESSAGES.targetHasPr,
    ],
    [
      'remote: error: hook declined',
      'push_mirror_target_rejected',
      PUSH_MIRROR_ERROR_MESSAGES.targetRejected,
    ],
    [
      'protected branch hook declined',
      'push_mirror_target_rejected',
      PUSH_MIRROR_ERROR_MESSAGES.targetRejected,
    ],
    [
      'Permission denied (publickey)',
      'push_mirror_target_blocked',
      PUSH_MIRROR_ERROR_MESSAGES.targetBlocked,
    ],
    ['something unexpected', 'push_mirror_failed', PUSH_MIRROR_ERROR_MESSAGES.failed],
  ]

  for (const [raw, code, message] of cases) {
    it(`maps ${code} from ${raw}`, () => {
      expect(mapPushMirrorError(raw)).toMatchObject({ code, message, detail: raw })
    })
  }

  it('returns null for empty errors and truncates detail to 4000 chars with a marker', () => {
    expect(mapPushMirrorError(null)).toBeNull()
    expect(mapPushMirrorError('   ')).toBeNull()

    const raw = 'x'.repeat(5_000)
    const mapped = mapPushMirrorError(raw)
    expect(mapped).not.toBeNull()
    expect(mapped?.detail.length).toBeLessThanOrEqual(4_000)
    expect(mapped?.detail.endsWith('（原始错误过长，已截断）')).toBe(true)
    expect(mapped?.code).toBe('push_mirror_failed')
  })
})

describe('pushMirrorSyncTimeoutMs', () => {
  it('uses max(310s, mirrors×300s+60s)', () => {
    expect(pushMirrorSyncTimeoutMs(0)).toBe(310_000)
    expect(pushMirrorSyncTimeoutMs(1)).toBe(360_000)
    expect(pushMirrorSyncTimeoutMs(2)).toBe(660_000)
    expect(pushMirrorSyncTimeoutMs(10)).toBe(3_060_000)
  })

  it('treats invalid / negative counts as zero', () => {
    expect(pushMirrorSyncTimeoutMs(-3)).toBe(310_000)
    expect(pushMirrorSyncTimeoutMs(Number.NaN)).toBe(310_000)
    expect(pushMirrorSyncTimeoutMs(1.9)).toBe(360_000)
  })
})

describe('error mapping and stop messages', () => {
  it('keeps stable codes while converting Gitea errors for RPC', () => {
    const mapped = pushMirrorRpcError(
      new GiteaRepoError('gitea_unreachable', '连接 Gitea 失败', 'detail'),
    )
    expect(mapped.code).toBe('gitea_unreachable')
    expect(mapped.message).toBe('连接 Gitea 失败')
  })

  it('preserves an existing push mirror error code', () => {
    const mapped = toGiteaPushMirrorError(
      new GiteaPushMirrorError('gitea_push_mirror_target_blocked', 'blocked', 'detail'),
    )
    expect(mapped.code).toBe('gitea_push_mirror_target_blocked')
    expect(mapped.detail).toBe('detail')
  })

  it('writes actionable fail-closed delete messages per reason', () => {
    expect(pushMirrorStopMessage('unreachable', '代码库')).toContain('代码库未删除')
    expect(pushMirrorStopMessage('token', '代码库')).toContain('服务令牌无效')
    expect(pushMirrorStopMessage('disabled', '代码库')).toContain('镜像功能已关闭')
    expect(pushMirrorStopMessage('config', '代码库')).toContain(
      'Gitea 配置不可用，无法停止代码同步，代码库未删除',
    )
    expect(pushMirrorStopMessage('archived', '代码库')).toContain('已归档')
    expect(pushMirrorStopMessage('mirror', '代码库', 'git.example.test:3000')).toContain(
      '代码同步「git.example.test:3000」停止失败',
    )
    expect(pushMirrorStopMessage('mirror', '代码库')).toContain('未知目标')
    expect(pushMirrorStopMessage('failed', '团队')).toContain('团队未删除')
  })
})
