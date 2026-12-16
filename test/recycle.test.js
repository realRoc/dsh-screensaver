// 常驻进程解锁后换新：bin/ 收到 RECYCLE_EXIT 再起一个（带 DSH_SCREENSAVER_RECYCLED），收到别的退出码就跟着退。
// 用假的 Electron（ELECTRON_OVERRIDE_DIST_PATH 指过去的 shell 脚本），按次数退出不同的码，不真起 Electron。
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { busyRetryMs } from '../lib/launcher.js'

const DIR = fileURLToPath(new URL('../node_modules/.cache/recycle-test', import.meta.url))
const BIN = fileURLToPath(new URL('../bin/dsh-screensaver.js', import.meta.url))
afterEach(() => rmSync(DIR, { recursive: true, force: true }))

/** 假 Electron：第 n 次运行退出 codes[n]，每次把 DSH_SCREENSAVER_RECYCLED 记一行 */
function fakeElectron(codes) {
  const macos = join(DIR, 'dist', 'Electron.app', 'Contents', 'MacOS')
  mkdirSync(macos, { recursive: true })
  const log = join(DIR, 'runs.log')
  const count = join(DIR, 'count')
  writeFileSync(count, '0')
  const script = `#!/bin/sh
n=$(cat "${count}")
echo "\${DSH_SCREENSAVER_RECYCLED:-0}" >> "${log}"
echo $((n + 1)) > "${count}"
set -- ${codes.join(' ')}
shift "$n"
exit "$1"
`
  const bin = join(macos, 'Electron')
  writeFileSync(bin, script)
  chmodSync(bin, 0o755)
  return { dist: join(DIR, 'dist'), runs: () => readFileSync(log, 'utf8').trim().split('\n') }
}

function runBin(dist) {
  const env = { ...process.env, ELECTRON_OVERRIDE_DIST_PATH: dist, DSH_SCREENSAVER_HOME: join(DIR, 'home') }
  delete env.DSH_SCREENSAVER_RECYCLED
  try {
    execFileSync(process.execPath, [BIN], { env, stdio: 'ignore', timeout: 20_000 })
    return 0
  } catch (e) {
    return e.status
  }
}

describe.runIf(process.platform === 'darwin')('bin/ 换新', () => {
  it('RECYCLE_EXIT 再起一个（这次带 recycled），退出码 0 就跟着退', () => {
    const fake = fakeElectron([75, 75, 0])
    expect(runBin(fake.dist)).toBe(0)
    expect(fake.runs()).toEqual(['0', '1', '1'])
  })

  it('别的退出码不重起，原样带出去', () => {
    const fake = fakeElectron([3])
    expect(runBin(fake.dist)).toBe(3)
    expect(fake.runs()).toEqual(['0'])
  })

  it('换新起来的抢不到锁（BUSY_EXIT）隔一会儿再试', () => {
    const fake = fakeElectron([75, 76, 0])
    expect(runBin(fake.dist)).toBe(0)
    expect(fake.runs()).toEqual(['0', '1', '1'])
  }, 20_000)
})

describe('busyRetryMs', () => {
  it('5 秒起翻倍，最多 1 分钟', () => {
    expect([0, 1, 2, 3, 4, 10].map(busyRetryMs)).toEqual([5_000, 10_000, 20_000, 40_000, 60_000, 60_000])
  })
})
