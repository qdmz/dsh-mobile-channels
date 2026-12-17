import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, lstatSync, realpathSync, readFileSync, symlinkSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureRegistered, profileNameOf, startRegistration } from '../src/core/registration.js'
import { InstanceLock, LOCK_FILE } from '../src/core/instance-lock.js'

function layout () {
  const home = mkdtempSync(join(tmpdir(), 'dmc-reg-'))
  const web = join(home, 'profiles', 'web', 'node_modules')
  const mobile = join(home, 'profiles', 'mobile', 'node_modules')
  const pkg = join(web, 'dsh-mobile-channels')
  mkdirSync(pkg, { recursive: true })
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: 'dsh-mobile-channels', version: '9.9.9', dshMobileDataServices: [{ service: 'dsh-mobile-channels', allow: ['/api/dsh-channels/'] }] }))
  mkdirSync(join(mobile, 'dsh-mobile-plugin'), { recursive: true })
  return { home, web, mobile, pkg }
}
const rt = (nm) => () => ({ status: () => ({ profileNodeModules: nm }) })

test('profile 名取自 DSH_HOME/profiles/<name>/node_modules', () => {
  assert.equal(profileNameOf('/h/.dsh/profiles/mobile/node_modules'), 'mobile')
  assert.equal(profileNameOf('/opt/dsh/node_modules'), null)
  assert.equal(profileNameOf(null), null)
})

test('移动端插件在另一个 profile：建符号链接，移动端插件扫描时能读到声明', () => {
  const { mobile, pkg } = layout()
  const r = ensureRegistered({ getRuntime: rt(mobile), pkgDir: pkg })
  assert.equal(r.state, 'linked')
  assert.equal(r.profile, 'mobile')
  const link = join(mobile, 'dsh-mobile-channels')
  assert.ok(lstatSync(link).isSymbolicLink())
  assert.equal(realpathSync(link), realpathSync(pkg))
  assert.equal(JSON.parse(readFileSync(join(link, 'package.json'), 'utf8')).dshMobileDataServices[0].service, 'dsh-mobile-channels')
  // 再查一次：已在，不再动
  const again = ensureRegistered({ getRuntime: rt(mobile), pkgDir: pkg })
  assert.equal(again.state, 'installed')
  assert.equal(again.self, true)
})

test('同一个 profile（正常安装）：什么都不动', () => {
  const { web, pkg } = layout()
  const r = ensureRegistered({ getRuntime: rt(web), pkgDir: pkg })
  assert.deepEqual([r.state, r.self, r.profile], ['installed', true, 'web'])
})

test('没有移动端插件运行时（没加载 / 源码树直挂）：no-runtime', () => {
  const { pkg } = layout()
  assert.equal(ensureRegistered({ getRuntime: () => null, pkgDir: pkg }).state, 'no-runtime')
  assert.equal(ensureRegistered({ getRuntime: () => { throw new Error('x') }, pkgDir: pkg }).state, 'no-runtime')
})

test('坏掉的旧链接会被替换；同名真实目录（别的包）不动', () => {
  const { mobile, pkg } = layout()
  const link = join(mobile, 'dsh-mobile-channels')
  symlinkSync(join(mobile, 'gone'), link)
  assert.equal(ensureRegistered({ getRuntime: rt(mobile), pkgDir: pkg }).state, 'linked')
  const other = layout()
  mkdirSync(join(other.mobile, 'dsh-mobile-channels'))
  writeFileSync(join(other.mobile, 'dsh-mobile-channels', 'package.json'), JSON.stringify({ name: 'something-else' }))
  const r = ensureRegistered({ getRuntime: rt(other.mobile), pkgDir: other.pkg })
  assert.equal(r.state, 'link-failed')
  assert.ok(existsSync(join(other.mobile, 'dsh-mobile-channels', 'package.json')))
})

test('移动端插件晚加载：重试到登记上为止', () => {
  const { mobile, pkg } = layout()
  let ready = false
  const queue = []
  const reg = startRegistration({ getRuntime: () => (ready ? rt(mobile)() : null), pkgDir: pkg, schedule: (fn) => { queue.push(fn); return queue.length }, cancel: () => {} })
  queue.shift()()
  assert.equal(reg.current().state, 'no-runtime')
  ready = true
  queue.shift()()
  assert.equal(reg.current().state, 'linked')
  assert.equal(queue.length, 0)
})

test('单实例锁：第二个进程 standby，持锁进程退出后可接管；pid 复用视为过期', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dmc-lock-'))
  const alive = new Set([101, 202])
  const isAlive = (pid) => alive.has(pid)
  const a = new InstanceLock(dir, { pid: 101, hostname: 'h', profile: 'mobile', isAlive })
  const b = new InstanceLock(dir, { pid: 202, hostname: 'h', profile: 'web', isAlive })
  assert.equal(a.tryAcquire().held, true)
  const rb = b.tryAcquire()
  assert.equal(rb.held, false)
  assert.equal(rb.holder.pid, 101)
  assert.equal(rb.holder.profile, 'mobile')
  alive.delete(101) // 持锁进程没正常释放就退出了
  assert.equal(b.tryAcquire().held, true)
  assert.equal(JSON.parse(readFileSync(join(dir, LOCK_FILE), 'utf8')).pid, 202)
  b.release()
  assert.equal(existsSync(join(dir, LOCK_FILE)), false)
  // 不是自己的锁不删
  a.tryAcquire(); b.release(); assert.equal(existsSync(join(dir, LOCK_FILE)), true)
})

test('standby 进程：/v1/info 照回（带 instance/registration），其余接口 503 standby', async () => {
  const { createAdminHandler } = await import('../src/admin/api.js')
  const http = await import('node:http')
  const gateway = { kindInfo: () => [], options: { approvalMode: 'im', approvalTimeoutMs: 1 }, approvals: { list: () => [] }, listChannels: () => [] }
  const handle = createAdminHandler({ gateway, mode: 'embedded', version: 'x', runtime: () => ({ instance: { state: 'standby', pid: 2, holder: { pid: 1, profile: 'mobile' } }, registration: { state: 'linked', profile: 'mobile', ownProfile: 'web' } }) })
  const srv = http.createServer((req, res) => handle(req, res)).listen(0)
  await new Promise((r) => srv.once('listening', r))
  const base = `http://127.0.0.1:${srv.address().port}/api/dsh-channels/v1`
  try {
    const info = await (await fetch(`${base}/info`)).json()
    assert.equal(info.instance.state, 'standby')
    assert.equal(info.registration.profile, 'mobile')
    const r = await fetch(`${base}/channels`)
    assert.equal(r.status, 503)
    const j = await r.json()
    assert.equal(j.error.code, 'standby')
    assert.match(j.error.message, /pid 1，profile mobile/)
  } finally { srv.close() }
})

test('同一进程挂了两次（bundle + 手工 insert）：第二个实例 standby，不会双开', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dmc-lock2-'))
  const a = new InstanceLock(dir, { profile: 'mobile' })
  const b = new InstanceLock(dir, { profile: 'mobile' })
  assert.equal(a.tryAcquire().held, true)
  const r = b.tryAcquire()
  assert.equal(r.held, false)
  assert.equal(r.holder.sameProcess, true)
  a.release()
  assert.equal(b.tryAcquire().held, true)
  b.release()
})
