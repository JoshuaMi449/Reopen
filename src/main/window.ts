// 主窗口管理：创建、显示、关闭时最小化到托盘（PRD 3.6 通用设置）
import { app, BrowserWindow, screen, shell } from 'electron'
import { is } from '@electron-toolkit/utils'
import { readdir } from 'fs/promises'
import { homedir } from 'os'
import { join, resolve } from 'path'
import icon from '../../resources/icon.png?asset'
import { getSettings, listProjects, saveSettings } from './store'
import { clampWindowBounds } from '../shared/windowBounds'

let mainWindow: BrowserWindow | null = null
let quitting = false
let windowReady = false
let pendingAction: string | undefined
let pendingActivate = false

/** 主窗口是否被应用主动隐藏（win.hide() / Cmd+H / 收进托盘）。不能拿 isVisible()
 *  判断：窗口留在别的 Space 时 isVisible() 也是 false，切屏时会被误判成「窗口收起来了」
 *  而强行唤起（activate → showMainWindow → 抢焦点置顶，2026-12-11 用户复现） */
let windowHidden = false

export function isMainWindowHidden(): boolean {
  return windowHidden
}

export function markQuitting(): void {
  quitting = true
}

let quitConfirmed = false

/** 标记退出已确认（托盘右键退出等明确路径跳过 ⌘Q 确认框） */
export function markQuitConfirmed(): void {
  quitConfirmed = true
  markQuitting()
}

export function isQuitConfirmed(): boolean {
  return quitConfirmed
}

/** 主窗口引用（设置窗口 parent 用：设置只盖在主窗口上，不置顶于其他应用，用户澄清） */
export function getMainWindow(): BrowserWindow | null {
  return mainWindow
}

/** 当前生效的应用身份（去重用）。原生层建/销状态项也会直接改身份，走
 *  noteActivationPolicy 同步，别让它失真 */
let activationPolicy: 'regular' | 'accessory' | null = null

/** 只在身份真的变化时才调 setActivationPolicy：重复设成同一个值会让 macOS 把应用
 *  重新激活一次并把窗口顶到最前——切桌面回来时窗口拿到焦点 → focus 回调再设一次
 *  regular，窗口就自己跑到最上面（用户 2026-11-12 反馈，明明没点过） */
function applyActivationPolicy(policy: 'regular' | 'accessory'): void {
  if (policy === activationPolicy) return
  activationPolicy = policy
  app.setActivationPolicy(policy)
  if (policy === 'regular') {
    // 身份切换会把 Dock 图标重置回 Electron 默认（createWindow 里那次 setIcon 被覆盖），补贴一次
    app.dock?.setIcon(icon)
  }
}

/** 原生层（createStatusItem / destroyStatusItem）改完身份后同步缓存 */
export function noteActivationPolicy(policy: 'regular' | 'accessory'): void {
  activationPolicy = policy
}

/** 托盘开启时始终 Accessory（纯菜单栏）：窗口可见也不切 Regular。
 *  Regular 应用会被 macOS 当成该 Space 的「活跃应用」——从别的桌面切回来时系统会
 *  自动激活它、把窗口按栈序前置并抢走焦点（点企业微信菜单栏图标跳转时企业微信被
 *  压在下面，2026-12-11 日志实锤：activate→focus→show 全来自系统）。Accessory
 *  不参与 Dock/Cmd+Tab 的应用切换，切 Space 时不会被系统恢复成前台。
 *  托盘关闭时钉死 Regular（Dock 是唯一入口）；非 macOS 跳过。 */
function setDockMode(docked: boolean): void {
  if (process.platform !== 'darwin') return
  void docked
  if (getSettings().trayEnabled) applyActivationPolicy('accessory')
  else applyActivationPolicy('regular')
}

export function createWindow(): void {
  windowReady = false
  windowHidden = false
  // 默认尺寸按主屏工作区 55% 宽、16:10 比例（默认再宽一点，比例=电脑屏幕比例）
  const { workArea } = screen.getPrimaryDisplay()
  const winWidth = Math.min(Math.max(Math.round(workArea.width * 0.55), 1200), 2000)
  const winHeight = Math.round(winWidth * 0.625)
  // 上次的位置尺寸优先；外接屏拔掉/分辨率变小时由 clampWindowBounds 回落到主屏居中
  const fallbackBounds = {
    x: Math.round(workArea.x + (workArea.width - winWidth) / 2),
    y: Math.round(workArea.y + (workArea.height - winHeight) / 2),
    width: winWidth,
    height: winHeight
  }
  const bounds = clampWindowBounds(
    getSettings().windowBounds,
    screen.getAllDisplays().map((d) => ({ bounds: d.bounds, workArea: d.workArea })),
    { width: 1200, height: 620 },
    fallbackBounds
  )

  // macOS Dock 图标：dev 模式跑的是裸 Electron（Dock 显示 Electron 默认图标），显式设置；
  // 打包成 .app 后由 bundle 里的 icns 接管，此处同样生效无冲突（用户问"为什么还是 Electron"）
  if (process.platform === 'darwin') app.dock?.setIcon(icon)

  mainWindow = new BrowserWindow({
    // 三栏布局默认宽度（左 190 固定、中间 4 列卡片 950、自启面板占 1 列 224、日志占 2 列 456；窗口可调）
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    // 最小宽度 1200（精确最小 1156=190 侧栏+16 padding+950 四列，保证最小窗口下仍 4 列；
    //  再留滚动条余量——开日志抽屉（占 2 列 456）后卡片区稳定剩 2 列，不塌成 1 列
    minWidth: 1200,
    minHeight: 620,
    show: false,
    autoHideMenuBar: true,
    // macOS 隐藏标题栏：红黄绿按钮浮在内容上，没有深色黑边
    ...(process.platform === 'darwin' ? { titleBarStyle: 'hiddenInset' as const } : {}),
    ...(process.platform === 'linux' ? { icon } : {}),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false
    }
  })

  // 记住窗口位置尺寸：防抖写盘（拖动/缩放过程不反复写）；最大化/全屏时不记，取消后恢复原尺寸
  let boundsTimer: NodeJS.Timeout | undefined
  const rememberBounds = (): void => {
    if (!mainWindow || mainWindow.isDestroyed()) return
    if (mainWindow.isMaximized() || mainWindow.isFullScreen()) return
    clearTimeout(boundsTimer)
    boundsTimer = setTimeout(() => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        saveSettings({ windowBounds: mainWindow.getBounds() })
      }
    }, 600)
  }
  mainWindow.on('resize', rememberBounds)
  mainWindow.on('move', rememberBounds)

  mainWindow.on('ready-to-show', () => {
    windowReady = true
    // 手动打开（Dock/Launchpad/open 命令）→ 窗口直接到前台（2026-09-07 用户：你打开的不显示窗口）；
    // 开机自启那次才只显示不抢焦点（不打断用户）
    const atLogin = process.platform === 'darwin' && app.getLoginItemSettings().wasOpenedAtLogin
    showMainWindow(pendingAction, pendingActivate || !atLogin)
    pendingAction = undefined
    pendingActivate = false
  })

  // TCC 预热弹窗只在窗口前台时出现：第一次获得焦点才触发（后台启动会被系统吞掉，
  // 2026-09-07 用户反馈预热弹窗没出现）；每个签名只弹一次，已授权静默通过
  // 以下窗口事件一律不做身份切换：macOS 在切换 Space 时会让窗口触发 hide/show
  // （窗口离开/回到当前桌面），在锁屏、系统调度时也可能触发 focus。每次真实的
  // setActivationPolicy 切换都会让 macOS 重新激活应用并把窗口顶到最前——所以身份
  // 只由显式操作切换：hideMainWindow（收进托盘）→ accessory，showMainWindow → regular。
  // 2026-12-11 日志实锤：切 Space 往返一次就会 setActivationPolicy(accessory)→(regular)。
  mainWindow.on('focus', () => {
    prewarmTccAccess()
  })

  // 关闭窗口 = 最小化到托盘（默认开；⌘Q 走 before-quit 不拦截）
  mainWindow.on('close', (e) => {
    if (!quitting && getSettings().closeToTray) {
      e.preventDefault()
      hideMainWindow()
    }
  })

  // 托盘形态：窗口隐藏（hideMainWindow/Cmd+H 都汇聚到这里）或销毁（closeToTray 关）→
  // 回 Accessory。最小化走 'minimize' 不触发 hide → 保持 Regular、Dock 保留（标准 macOS 行为）
  mainWindow.on('hide', () => {
    // Space 切换触发的 hide：窗口仍是 visible（只是不在当前桌面），不能当作用户隐藏
    if (mainWindow?.isVisible()) return
    // 真正隐藏（Cmd+H / closeToTray）：此时 isVisible 已为 false
    windowHidden = true
    setDockMode(false)
  })
  mainWindow.on('closed', () => setDockMode(false))

  mainWindow.webContents.setWindowOpenHandler((details) => {
    shell.openExternal(details.url)
    return { action: 'deny' }
  })

  // HMR for renderer base on electron-vite cli.
  // Load the remote URL for development or the local html file for production.
  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

/** 显示主窗口（托盘面板"打开主窗口"、⌥+R 等调用；可附带菜单动作）。
 *  托盘开启时应用常驻 Accessory（菜单栏形态），显示窗口不切身份（见 setDockMode）；
 *  activate=false 用于首启/重建自动显示——只 show 不抢焦点（开机自启不打断用户） */
export function showMainWindow(action?: string, activate = true): void {
  if (!mainWindow || mainWindow.isDestroyed()) createWindow()
  if (!windowReady) {
    pendingAction = action ?? pendingAction
    pendingActivate ||= activate
    return
  }
  windowHidden = false
  setDockMode(true)
  mainWindow?.show()
  if (activate) {
    app.focus({ steal: true })
    mainWindow?.focus()
  }
  if (action) {
    mainWindow?.webContents.send('app:menu-action', action)
  }
}

/** 显式隐藏主窗口（收进托盘/Cmd+H）：这里才切回 Accessory；Space 切换的系统
 *  hide 事件不切（见 createWindow 事件注册处的说明） */
export function hideMainWindow(): void {
  windowHidden = true
  mainWindow?.hide()
  setDockMode(false)
}

/** 全局快捷键：窗口可见且聚焦 → 隐藏；否则唤起（PRD 3.6 全局唤起窗口） */
export function toggleMainWindow(): void {
  if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() && mainWindow.isFocused()) {
    hideMainWindow()
    return
  }
  showMainWindow()
}

// 启动预热（方案 A）：项目在 TCC 保护目录（下载/桌面/文稿）里时，窗口第一次聚焦后
// 主动读一次这些目录——未授权的签名触发系统授权弹窗（点一次「允许」，无密码）；
// 批准后本次运行 Reopen 及其子进程（dev 服务）访问这些目录全部畅通。授权过的签名静默通过
let prewarmed = false

function prewarmTccAccess(): void {
  if (process.platform !== 'darwin' || prewarmed) return
  prewarmed = true
  const protectedDirs = [
    join(homedir(), 'Downloads'),
    join(homedir(), 'Desktop'),
    join(homedir(), 'Documents')
  ]
  const hasProtected = listProjects().some(
    (p) =>
      p.type !== 'group' &&
      protectedDirs.some((d) => resolve(String(p.path ?? '')).startsWith(d + '/'))
  )
  if (!hasProtected) return
  // 异步请求目录权限，不在延时后强制抢回前台。
  for (const d of protectedDirs) {
    void readdir(d).catch(() => {})
  }
}
