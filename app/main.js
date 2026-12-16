// Electron 入口。两种跑法：
//
// 1. dsh 插件的子进程（lib/index.js 起的，DSH_SCREENSAVER_CONTROL=stdin）：
//    stdin 一行一条 JSON 指令，stdout 回 JSON（都带 "$" 字段，别的输出当日志），stdin 断了（dsh 退出）就收尾退出。
//      → { "$": "start", "theme": "subspace" }           开屏保（theme 可省；给了就所有屏幕都用它）
//      → { "$": "start", "screens": ["magic-tower", "subspace"] }   这一次每块屏幕的主题（主屏第一，见 screens.js）
//      → { "$": "config", "config": { ... } }            改配置
//      → { "$": "themes", "id": 1 }                      列主题        ← { "$": "reply", "id": 1, "result": [...] }
//      → { "$": "lid", "action": "status|authorize|revoke|on|off", "id": 2 }
//      ← { "$": "state", "active": true }               屏保开了 / 关了
// 2. 单独跑（bin/dsh-screensaver.js）：`--now [主题]` 马上开，解开后退出；不带就常驻，等快捷键 / 空闲自动开。
//    配置从 DSH_SCREENSAVER_CONFIG（JSON）读（bin/ 把数据目录的 config.json 和调用方带的合好了放进来）。
// 常驻的（上面两种里不带 --now 的）每次解锁后用 RECYCLE_EXIT 退出，起它的那边马上换一个新进程：
// 屏保开过一次，GPU 进程就留着上 GB 的显存缓存不还，新进程平时只占 80 MB 左右。
import { app, dialog } from 'electron'
import { BUSY_EXIT, RECYCLE_EXIT } from '../lib/launcher.js'
import { registerScheme, serveScheme } from './paths.js'
import { saverLang, Screensaver } from './saver.js'

const argv = process.argv.slice(2)
const nowAt = argv.indexOf('--now')
const now = nowAt >= 0
const nowTheme = now && argv[nowAt + 1] && !argv[nowAt + 1].startsWith('-') ? argv[nowAt + 1] : undefined
const controlled = process.env.DSH_SCREENSAVER_CONTROL === 'stdin'

function readConfig() {
  try {
    return JSON.parse(process.env.DSH_SCREENSAVER_CONFIG || '{}')
  } catch {
    return {}
  }
}

// 同一时间只开一个：第二次 `dsh-screensaver --now` 交给已经在跑的那个去开，
// 连同这次明说了的合盖不睡、每块屏幕的主题（比如桌宠开的、dsh 里配的是关，这一次也按桌宠的来）；没说就按那个实例自己的配置。
// 换新起来的常驻进程抢不到锁，是换新那一下有 `--now` 先拿了锁：退 BUSY_EXIT，起它的那边过一会儿再试
if (!app.requestSingleInstanceLock({ now, theme: nowTheme, lidAwake: readConfig().lidAwake, screens: readConfig().screens }))
  app.exit(!now && process.env.DSH_SCREENSAVER_RECYCLED ? BUSY_EXIT : 0)
registerScheme()
app.dock?.hide() // 不进程序坞，不抢 Cmd+Tab

const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`)
let saver = null
let quitting = false

async function quit(code = 0) {
  if (quitting) return
  quitting = true
  await saver?.shutdown().catch(() => {})
  app.exit(code)
}

async function handle(msg) {
  const reply = (result) => msg.id !== undefined && send({ $: 'reply', id: msg.id, result })
  const fail = (e) => msg.id !== undefined && send({ $: 'reply', id: msg.id, error: String(e?.message ?? e) })
  try {
    switch (msg.$) {
      case 'start':
        await saver.start(msg.theme, Array.isArray(msg.screens) ? { screens: msg.screens } : {})
        return reply(true)
      case 'config':
        saver.applyConfig(msg.config ?? {})
        return reply(true)
      case 'themes':
        return reply(saver.themes().map(({ id, name, sessions }) => ({ id, name, sessions: !!sessions })))
      case 'lid': {
        const act = {
          status: () => saver.lidState(),
          authorize: () => saver.authorizeLid(),
          revoke: () => saver.revokeLid(),
          on: () => saver.setLidManual(true),
          off: () => saver.setLidManual(false),
        }[msg.action]
        if (!act) throw new Error(`unknown lid action ${msg.action}`)
        return reply(await act())
      }
      default:
        throw new Error(`unknown command ${msg.$}`)
    }
  } catch (e) {
    fail(e)
  }
}

function attachStdin() {
  let rest = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (chunk) => {
    rest += chunk
    const lines = rest.split('\n')
    rest = lines.pop() ?? ''
    for (const line of lines) {
      if (!line.trim()) continue
      try {
        void handle(JSON.parse(line))
      } catch {
        console.error(`[dsh-screensaver] bad command: ${line.slice(0, 200)}`)
      }
    }
  })
  // dsh 退出 / 插件被卸：管道断了就收尾退出（屏保开着也关掉：没人能再收到指令）
  process.stdin.on('end', () => void quit())
  process.stdin.on('error', () => void quit())
}

async function main() {
  await app.whenReady()
  serveScheme()
  saver = new Screensaver(readConfig(), {
    recycled: !!process.env.DSH_SCREENSAVER_RECYCLED,
    say: (text) => (controlled ? send({ $: 'log', text }) : console.log(text)),
    onState: (active) => {
      if (controlled) send({ $: 'state', active })
      if (active) return
      // 单独跑、--now 开的：解开就退出
      if (now && !controlled) void quit()
      // 常驻的：解开后换个新进程，把屏保期间涨上去的内存还给系统。
      // 手动开着的合盖不睡交接给新进程（lidawake.js 的 handoff / adopt），不关。
      // 正在退出（quit() 里 shutdown 关屏保也会走到这里）不换新也不交接：shutdown 接着会把合盖不睡关掉
      else if (!now && !quitting) {
        if (saver.lidManual) saver.lid.handoff()
        void quit(RECYCLE_EXIT)
      }
    },
  })
  app.on('second-instance', (_e, _argv, _cwd, data) => {
    if (data?.now) void saver.start(data.theme, { lidAwake: data.lidAwake, screens: Array.isArray(data.screens) ? data.screens : undefined })
  })
  // 窗口全关了不走 Electron 默认的退出：要不要退、用什么退出码，由上面的 onState 决定
  // （常驻的解锁后退 RECYCLE_EXIT 换新进程，手动开着的合盖不睡先交接给新进程）
  app.on('window-all-closed', () => {})
  app.on('before-quit', (e) => {
    if (!quitting) {
      e.preventDefault()
      void quit()
    }
  })
  if (controlled) attachStdin()
  if (now) await saver.start(nowTheme)
  else if (!controlled) {
    const zh = saverLang() === 'zh'
    console.log(
      zh
        ? `[dsh-screensaver] 在后台等着：按 ${saver.shortcut ?? '（快捷键没注册上）'} 开屏保，Ctrl+C 退出`
        : `[dsh-screensaver] running: press ${saver.shortcut ?? '(no shortcut registered)'} to start, Ctrl+C to quit`,
    )
  }
}

process.on('SIGINT', () => void quit())
process.on('SIGTERM', () => void quit())

main().catch((e) => {
  console.error(e)
  dialog.showErrorBox('dsh-screensaver', String(e?.stack ?? e))
  app.exit(1)
})
