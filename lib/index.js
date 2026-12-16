// dsh 宿主插件：dsh 一启动就在后台起屏保进程（Electron 子进程，不进程序坞），dsh 退出时一起收走。
// 平时什么都不显示；按 ⌃⌥⌘L、在 dsh 里输 /screensaver、让 agent 调 screensaver 工具、或者空闲够久才盖住屏幕。
//
// 配置（cordis.patch.yml 里 dsh-screensaver 的 config，或者 profile 自己覆盖）：
//   theme        默认主题 id：basic（时钟）、subspace（亚空间跃迁）、magic-tower（魔法书斋），都随包自带……
//   screens      每块屏幕的主题 id 列表：主屏第一，其余从左到右，屏幕多的用最后一个；不写 / 空列表 = 所有屏幕都用 theme
//   idleMinutes  键鼠空闲多少分钟自动开，0 不自动开（默认 0）
//   lidAwake     开屏保时顺便打开「合盖不睡」（要先 /screensaver lid authorize 授权一次；默认 true，false 关掉）
//   shortcut     全局快捷键，Electron accelerator 写法；空字符串不注册（默认 Control+Alt+Command+L）
//   desktop      false 就不起屏保进程（比如没图形界面的机器）
//
// 不 import dsh 的包：从 GitHub 装的插件在 profile 的 node_modules 里，解析不到全局装的 @deepseek-ai/*。
import { BUSY_EXIT, busyRetryMs, launch, RECYCLE_EXIT } from './launcher.js'
import { saver } from './bridge.js'
import { KEYS } from './settings.js'

export const name = 'dsh-screensaver'


/** 插件配置里屏保进程认的那几项 */
export function saverConfig(config) {
  const out = {}
  for (const k of KEYS) if (config?.[k] !== undefined && config[k] !== null) out[k] = config[k]
  return out
}

export function apply(ctx, config = {}) {
  const logger = ctx.logger ?? console
  const log = (line) => logger.info(`[dsh-screensaver] ${String(line).replace(/^\[dsh-screensaver\]\s*/, '')}`)
  if (config.desktop === false) return
  if (process.platform !== 'darwin') {
    logger.warn('[dsh-screensaver] only macOS is supported for now; not starting')
    return
  }

  let child = null
  let disposed = false
  ctx.on('dispose', () => {
    disposed = true
    const proc = child
    if (!proc) return
    saver.detach(proc)
    // 关掉 stdin 屏保进程会自己收尾退出（合盖不睡恢复、屏保关掉）；3 秒还没走再强杀
    proc.stdin?.end()
    setTimeout(() => {
      if (proc.exitCode === null) proc.kill()
    }, 3000).unref()
  })

  // 第一次可能要下 Electron（约 100 MB）：放后台，不挡 dsh 启动
  let busy = 0
  const start = (recycled = false) =>
    launch({ control: true, recycled, config: saverConfig(config), log })
      .then((proc) => {
        if (disposed) {
          proc.stdin?.end()
          return
        }
        child = proc
        saver.attach(proc, log)
        proc.stdin.on('error', () => {}) // 屏保进程先退了，再写就是 EPIPE，不用管
        proc.on('error', (err) => logger.warn(`[dsh-screensaver] failed to start: ${err.message}`))
        proc.on('exit', (code) => {
          saver.detach(proc)
          if (child === proc) child = null
          if (disposed) return
          // 解锁后换新进程（把屏保期间涨上去的内存还给系统），不是出事了；
          // 换新起来的抢不到锁（换新那一下有 --now 先拿了锁）就隔一会儿再试
          if (code === RECYCLE_EXIT) {
            busy = 0
            void start(true)
          } else if (code === BUSY_EXIT) setTimeout(() => !disposed && void start(true), busyRetryMs(busy++)).unref()
          else log(`screen saver process exited (${code})`)
        })
        if (!recycled) log('ready: Control+Option+Command+L or /screensaver to start')
      })
      .catch((err) => logger.warn(`[dsh-screensaver] not started: ${err.message}`))
  void start()
}
