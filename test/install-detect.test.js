import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

// install.sh 的宿主检测（--dry-run，假的 /proc 与 systemctl）：移动端插件在 profile 外（/opt/dsh-mobile）的布局。
const roots = []
after(() => { for (const r of roots) fs.rmSync(r, { recursive: true, force: true }) })
const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'install.sh')

function setup ({ envVar = 'profile', environReadable = true, unitEnv = '' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dmc-inst-'))
  roots.push(root)
  const home = path.join(root, 'home'); const dshHome = path.join(root, 'srv', '.dsh')
  const opt = path.join(root, 'opt', 'dsh-mobile')
  fs.mkdirSync(path.join(dshHome, 'profiles', 'mobile', 'node_modules'), { recursive: true })
  fs.mkdirSync(path.join(dshHome, 'profiles', 'web', 'node_modules'), { recursive: true })
  fs.mkdirSync(home, { recursive: true }); fs.mkdirSync(opt, { recursive: true })
  fs.writeFileSync(path.join(opt, 'package.json'), JSON.stringify({ name: 'dsh-mobile-plugin', version: '0.5.197' }))
  fs.writeFileSync(path.join(opt, 'host.js'), '')
  fs.mkdirSync(path.join(root, 'proc', '1'), { recursive: true }); fs.writeFileSync(path.join(root, 'proc', '1', 'cmdline'), '/sbin/init\0')
  const proc = path.join(root, 'proc', '4242'); fs.mkdirSync(proc, { recursive: true })
  fs.writeFileSync(path.join(proc, 'cmdline'), ['/usr/bin/node', 'host.js', ''].join('\0'))
  fs.symlinkSync(opt, path.join(proc, 'cwd'))
  fs.writeFileSync(path.join(proc, 'cgroup'), '0::/system.slice/dsh-host.service\n')
  fs.writeFileSync(path.join(proc, 'status'), 'Name:\tnode\nUid:\t1000\t1000\t1000\t1000\n')
  const custom = path.join(root, 'scan')
  const nm = envVar === 'profile' ? path.join(dshHome, 'profiles', 'mobile', 'node_modules') : envVar === 'custom' ? custom : null
  const env = [`DSH_HOME=${dshHome}`, ...(nm ? [`DSH_MOBILE_PROFILE_NODE_MODULES=${nm}`] : []), '']
  if (environReadable) fs.writeFileSync(path.join(proc, 'environ'), env.join('\0'))
  const bin = path.join(root, 'bin'); fs.mkdirSync(bin)
  const sc = path.join(bin, 'fake-systemctl')
  fs.writeFileSync(sc, `#!/bin/sh\ncase "$*" in *Environment\\ *|*"-p Environment --value"*) echo '${unitEnv || `DSH_HOME=${dshHome}`}' ;; *) echo '' ;; esac\n`, { mode: 0o755 })
  return { root, home, dshHome, custom, sc }
}

function run (ctx, extra = []) {
  const r = spawnSync('bash', [SCRIPT, '--dry-run', ...extra], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: ctx.home, DSH_CHANNELS_PROC_ROOT: path.join(ctx.root, 'proc'), DSH_CHANNELS_SYSTEMCTL: ctx.sc, DSH_CHANNELS_ALLOW_ROOT: '1' },
  })
  return (r.stdout + r.stderr).replace(/\x1b\[[0-9;]*m/g, '')
}

test('/opt/dsh-mobile + 已设 DSH_MOBILE_PROFILE_NODE_MODULES：装进那个 profile、跟随宿主的 DSH_HOME、不再提示改服务', () => {
  const c = setup({ envVar: 'profile' })
  const o = run(c)
  assert.match(o, /检测到移动宿主/)
  assert.match(o, /服务 dsh-host\.service/)
  assert.match(o, new RegExp(`按宿主的来`))
  assert.match(o, /目标 profile: mobile$/m)
  assert.match(o, new RegExp(`--profile mobile add https://github.com/qdmz/dsh-mobile-channels/releases/download/v0\\.2\\.3/`))
  assert.doesNotMatch(o, /没设 DSH_MOBILE_PROFILE_NODE_MODULES/)
  // 幂等：再跑一次结果相同
  assert.equal(run(c).replace(/\s+$/, ''), o.replace(/\s+$/, ''))
})

test('/opt/dsh-mobile 没设变量、进程环境读不到：从 systemd 取 DSH_HOME，装进 mobile，并给出 drop-in 修复命令', () => {
  const c = setup({ envVar: null, environReadable: false })
  const o = run(c)
  assert.match(o, /取自 systemd 配置/)
  assert.match(o, /目标 profile: mobile$/m)
  assert.match(o, /没设 DSH_MOBILE_PROFILE_NODE_MODULES/)
  assert.ok(o.includes(`/etc/systemd/system/dsh-host.service.d/dsh-channels.conf`))
  assert.ok(o.includes(`Environment=DSH_MOBILE_PROFILE_NODE_MODULES=${path.join(c.dshHome, 'profiles', 'mobile', 'node_modules')}\\n`))
  assert.match(o, /sudo systemctl restart dsh-host/)
})

test('变量指向自定义扫描目录：装进 profile 并在扫描目录放链接', () => {
  const c = setup({ envVar: 'custom' })
  const o = run(c)
  assert.match(o, /目标 profile: mobile$/m)
  assert.ok(o.includes(`在移动宿主的扫描目录放链接：${c.custom}/dsh-mobile-channels`))
})

test('显式 --profile 仍然优先', () => {
  const c = setup({ envVar: 'profile' })
  assert.match(run(c, ['--profile', 'web']), /目标 profile: web$/m)
})
