/* `mps_mail`：插件里不该有域名，也不该有令牌。

   这一组测的是**分层与契约**，不是 ms7.pw：`chief/mail.js` 不认任何具体服务，
   只认 `GET {base}/inbox` 与 `GET {base}/message/<id>` 这个形状。所以这里全部用
   假的 fetch，真凭据一次都不出现在测试里。

   改之前这些用例是红的：那时根本没有工具，令牌写在宿主路由里。 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const mail = await import(pathToFileURL(join(root, 'lib/chief/mail.js')).href)

/** A home with an optional `dsh-zhou/mail.json`. */
function homeWith(file) {
  const home = mkdtempSync(join(tmpdir(), 'zhou-mail-'))
  if (file !== undefined) {
    mkdirSync(join(home, 'dsh-zhou'), { recursive: true })
    writeFileSync(join(home, 'dsh-zhou', 'mail.json'), JSON.stringify(file), 'utf8')
  }
  return home
}

/** A fetch stub that records every URL it was asked for. */
function stubFetch(answer, seen = []) {
  return async (url) => {
    seen.push(String(url))
    const value = typeof answer === 'function' ? answer(String(url)) : answer
    return {
      ok: value.ok !== false,
      status: value.status ?? 200,
      async text() { return JSON.stringify(value.body ?? {}) },
    }
  }
}

const configured = { base: 'https://mail.example', token: 'tok-123', retentionDays: 7, timeoutMs: 1000 }

test('no base and no token is a refusal, not an empty listing', async () => {
  const settings = await mail.readMailConfig({ home: homeWith(), config: {}, env: {} })
  assert.equal(settings.base, '')
  assert.equal(mail.mailConfigured(settings), false)
  const outcome = await mail.mailList(settings, {})
  assert.equal(outcome.ok, false)
  assert.equal(outcome.code, 'E_MAIL_NOT_CONFIGURED')
  assert.match(outcome.message, /mail\.json/)
})

test('layering: file fills what the row left empty, the row wins where it speaks', async () => {
  const home = homeWith({ base: 'https://from-file', token: 'file-token' })
  const fromFile = await mail.readMailConfig({ home, config: {}, env: {} })
  assert.equal(fromFile.base, 'https://from-file')
  assert.equal(fromFile.token, 'file-token')
  assert.equal(fromFile.source, 'file')

  // The shipped row carries base: '' — it must not blank the file.
  const blankRow = await mail.readMailConfig({ home, config: { base: '', token: '' }, env: {} })
  assert.equal(blankRow.base, 'https://from-file')

  const rowWins = await mail.readMailConfig({ home, config: { base: 'https://from-row' }, env: {} })
  assert.equal(rowWins.base, 'https://from-row')
  assert.equal(rowWins.token, 'file-token', 'a row that only names a base keeps the file token')

  const envOnly = await mail.readMailConfig({ home: homeWith(), config: {}, env: { MERU_MAIL_BASE: 'https://from-env', MERU_MAIL_TOKEN: 'env-token' } })
  assert.equal(envOnly.base, 'https://from-env')
  assert.equal(envOnly.source, 'env')
})

test('a bare host and a trailing slash both normalize to one base', () => {
  assert.equal(mail.normalizeMailConfig({ base: 'mail.example.com' }).base, 'https://mail.example.com')
  assert.equal(mail.normalizeMailConfig({ base: 'https://mail.example.com///' }).base, 'https://mail.example.com')
})

test('listing maps the contract and never puts the token anywhere but the query', async () => {
  const seen = []
  const fetchImpl = stubFetch({
    body: {
      ok: true,
      retentionDays: 7,
      messages: [{
        id: 'm1', from_addr: 'a@b.c', to_addr: 'inbox@example', subject: '主题',
        received_at: '2026-12-07T08:58:53.480Z', snippet: 'hello', size: 1492, read_at: '',
      }],
    },
  }, seen)
  const outcome = await mail.mailList(configured, { limit: 999, fetchImpl })
  assert.equal(outcome.ok, true)
  assert.equal(outcome.count, 1)
  assert.equal(outcome.retentionDays, 7)
  assert.deepEqual(outcome.messages[0], {
    id: 'm1', from: 'a@b.c', forwardedFrom: '', envelopeFrom: '',
    to: 'inbox@example', subject: '主题',
    receivedAt: '2026-12-07T08:58:53.480Z', snippet: 'hello', size: 1492, readAt: '',
  })
  const asked = new URL(seen[0])
  assert.equal(asked.origin + asked.pathname, 'https://mail.example/inbox')
  assert.equal(asked.searchParams.get('token'), 'tok-123')
  assert.equal(asked.searchParams.get('limit'), String(mail.MAIL_LIMIT_MAX), 'limit is clamped, not passed through')
  assert.equal(asked.searchParams.get('unread'), null, 'unread is absent unless asked for')
})

test('unread is a flag on the same route', async () => {
  const seen = []
  await mail.mailList(configured, { unread: true, fetchImpl: stubFetch({ body: { messages: [] } }, seen) })
  assert.equal(new URL(seen[0]).searchParams.get('unread'), '1')
})

test('reading one message returns its body and keeps attachments as metadata', async () => {
  const seen = []
  const outcome = await mail.mailRead(configured, 'a b', {
    fetchImpl: stubFetch({
      body: {
        ok: true,
        message: {
          id: 'a b', from_addr: 'x@y.z', to_addr: 'inbox@example', subject: 's',
          received_at: '2026-12-07T00:00:00.000Z', text: 'body', html: '<p>body</p>',
          attachments: [{ filename: 'a.pdf', type: 'application/pdf', size: 10 }], read_at: '2026-12-07T00:01:00.000Z',
        },
      },
    }, seen),
  })
  assert.equal(outcome.ok, true)
  assert.equal(outcome.message.text, 'body')
  assert.deepEqual(outcome.message.attachments, [{ filename: 'a.pdf', type: 'application/pdf', size: 10 }])
  assert.equal(new URL(seen[0]).pathname, '/message/a%20b', 'the id is escaped into the path')
  assert.equal(await mail.mailRead(configured, '   ', { fetchImpl: stubFetch({}) }).then((r) => r.code), 'E_MAIL_BAD_REQUEST')
})

test('a refusal carries the code and never echoes the token', async () => {
  const outcome = await mail.mailList(configured, {
    fetchImpl: stubFetch({ ok: false, status: 401, body: { code: 'E_MAIL_BAD_TOKEN', message: 'bad token tok-123' } }),
  })
  assert.equal(outcome.ok, false)
  assert.equal(outcome.code, 'E_MAIL_BAD_TOKEN')
  assert.ok(!outcome.message.includes('tok-123'), 'the token must not come back through an error')
  assert.match(outcome.message, /<token>/)

  const nonJson = await mail.mailList(configured, {
    fetchImpl: async () => ({ ok: false, status: 502, text: async () => '<html>bad gateway</html>' }),
  })
  assert.equal(nonJson.code, 'E_MAIL_NOT_JSON')
})

test('an unreachable mailbox is a code, and a timeout is its own code', async () => {
  const unreachable = await mail.mailList(configured, {
    fetchImpl: async () => { throw new Error('getaddrinfo ENOTFOUND mail.example') },
  })
  assert.equal(unreachable.code, 'E_MAIL_UNREACHABLE')
  assert.match(unreachable.message, /ENOTFOUND/)

  const timeout = await mail.mailList(configured, {
    fetchImpl: async () => {
      const error = new Error('The operation was aborted due to timeout')
      error.name = 'TimeoutError'
      throw error
    },
  })
  assert.equal(timeout.code, 'E_MAIL_TIMEOUT')
})

test('a Gmail rewrite names the mailbox that forwarded the copy', () => {
  assert.equal(
    mail.forwardedFrom('jiao310350+caf_=inbox=ms7.pw@gmail.com', 'Meru <noreply@npmjs.com>'),
    'jiao310350@gmail.com',
  )
  assert.equal(mail.forwardedFrom('someone@else.test', 'real@example.com'), 'someone@else.test')
  assert.equal(mail.forwardedFrom('', 'real@example.com'), '', 'nothing to derive without an envelope')
  assert.equal(
    mail.forwardedFrom('Real <real@example.com>', 'Real <real@example.com>'),
    '',
    'an envelope that matches the sender is not a forward',
  )
})

test('the listing and a single message both carry envelope and forwarder', async () => {
  const listing = await mail.mailList(configured, {
    fetchImpl: stubFetch({
      ok: true,
      body: {
        retentionDays: 7,
        messages: [{
          id: 'm1',
          from_addr: 'Meru <noreply@npmjs.com>',
          envelope_from: 'jiao310350+caf_=inbox=ms7.pw@gmail.com',
          to_addr: 'inbox@ms7.pw',
          subject: 'published',
          received_at: '2026-12-07T09:59:00Z',
          snippet: '3.25.0',
          size: 10,
          read_at: '',
        }],
      },
    }),
  })
  assert.equal(listing.ok, true)
  assert.equal(listing.messages[0].forwardedFrom, 'jiao310350@gmail.com')
  assert.equal(listing.messages[0].envelopeFrom, 'jiao310350+caf_=inbox=ms7.pw@gmail.com')
  assert.equal(listing.messages[0].from, 'Meru <noreply@npmjs.com>')

  const one = await mail.mailRead(configured, 'm1', {
    fetchImpl: stubFetch({
      ok: true,
      body: {
        message: {
          id: 'm1',
          from_addr: 'Meru <noreply@npmjs.com>',
          envelope_from: 'jiao310350+caf_=inbox=ms7.pw@gmail.com',
          to_addr: 'inbox@ms7.pw',
          subject: 'published',
          received_at: '2026-12-07T09:59:00Z',
          text: 'body',
          html: '',
          attachments: [],
          read_at: '',
        },
      },
    }),
  })
  assert.equal(one.ok, true)
  assert.equal(one.message.forwardedFrom, 'jiao310350@gmail.com')
})
