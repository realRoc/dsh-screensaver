// 找 Electron、起屏保进程。dsh 插件那边（lib/index.js）和单独跑（bin/）共用。
//
// electron 是本包的依赖，但从 GitHub 装插件时 pnpm 默认不跑依赖的安装脚本，electron 的二进制（约 100 MB）就没下。
// 所以第一次起的时候看一眼，没有就自己跑一遍 electron 包里的 install.js 把它下下来（从 Electron 官方的 GitHub Release，
// 设了 ELECTRON_MIRROR 就走镜像）。下过一次以后就不用了。
import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { PKG_DIR } from '../app/dirs.js'

/**
 * 常驻的屏保进程解锁后用这个退出码退出，起它的那边（bin/、lib/index.js）马上再起一个新的。
 * 屏保开着时 GPU 进程能涨到 1 GB 以上，窗口关了 Chromium 也不还；换个新进程，平时只占 80 MB 左右。
 */
export const RECYCLE_EXIT = 75

/**
 * 换新起来的进程抢不到单实例锁时用这个退出码：换新那一下（约 1 秒）正好有人跑了 `--now`，锁被它拿走了。
 * 起它的那边隔一会儿再试（busyRetryMs），等那个 `--now` 解锁退出后接回常驻；不然 ⌃⌥⌘L 就一直没了。
 * 只有换新起来的才这么退（launch 带 recycled）：第一次起就抢不到锁，是已经有常驻的了（比如 dsh 里那份），照旧退出码 0 让出来。
 */
export const BUSY_EXIT = 76

/** 第 n 次（从 0 数）抢不到锁后等多久再试：5 秒起，翻倍，最多 1 分钟 */
export const busyRetryMs = (n) => Math.min(5_000 * 2 ** n, 60_000)

function electronDir(pkgDir = PKG_DIR) {
  try {
    return dirname(createRequire(join(pkgDir, 'package.json')).resolve('electron/package.json'))
  } catch {
    return null
  }
}

/** 下好了的 Electron 可执行文件；没装 / 没下返回 null */
export function electronBinary(pkgDir = PKG_DIR) {
  if (process.env.ELECTRON_OVERRIDE_DIST_PATH) {
    try {
      return createRequire(join(pkgDir, 'package.json'))('electron')
    } catch {
      return null
    }
  }
  const dir = electronDir(pkgDir)
  if (!dir) return null
  try {
    const rel = readFileSync(join(dir, 'path.txt'), 'utf8').trim()
    const bin = join(dir, 'dist', rel)
    return rel && existsSync(bin) ? bin : null
  } catch {
    return null
  }
}

let installing = null

/** 确保 Electron 下好了，返回可执行文件路径 */
export function ensureElectron(log = console.error, pkgDir = PKG_DIR) {
  const bin = electronBinary(pkgDir)
  if (bin) return Promise.resolve(bin)
  const dir = electronDir(pkgDir)
  if (!dir) return Promise.reject(new Error(`electron is not installed next to ${pkgDir}; reinstall dsh-screensaver`))
  installing ??= new Promise((resolve, reject) => {
    log('[dsh-screensaver] first run: downloading the Electron runtime (~100 MB, once)')
    const child = spawn(process.execPath, [join(dir, 'install.js')], {
      cwd: dir,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let err = ''
    child.stderr.on('data', (b) => (err += b))
    child.on('error', (e) => {
      installing = null
      reject(e)
    })
    child.on('exit', (code) => {
      installing = null
      const done = electronBinary(pkgDir)
      if (code === 0 && done) resolve(done)
      else reject(new Error(`Electron download failed (${code}): ${err.trim().split('\n').slice(-3).join(' ')}`))
    })
  })
  return installing
}

/**
 * 起屏保进程。
 * @param {{ control?: boolean, recycled?: boolean, args?: string[], config?: object, log?: (line: string) => void }} opts
 *   control：dsh 子进程模式，stdin 收指令（app/main.js 开头有格式）
 *   recycled：这是换新（RECYCLE_EXIT 之后）再起的常驻进程，抢不到锁时退 BUSY_EXIT
 */
export async function launch({ control = false, recycled = false, args = [], config = {}, log = console.error } = {}) {
  const electron = await ensureElectron(log)
  const env = { ...process.env, DSH_SCREENSAVER_CONFIG: JSON.stringify(config) }
  if (control) env.DSH_SCREENSAVER_CONTROL = 'stdin'
  if (recycled) env.DSH_SCREENSAVER_RECYCLED = '1'
  else delete env.DSH_SCREENSAVER_RECYCLED
  // 从 Node 进程里起 electron 时这个变量会让它当成普通 Node 跑，别带过去
  delete env.ELECTRON_RUN_AS_NODE
  return spawn(electron, [PKG_DIR, ...args], {
    cwd: PKG_DIR,
    env,
    stdio: control ? ['pipe', 'pipe', 'pipe'] : 'inherit',
    windowsHide: true,
  })
}
