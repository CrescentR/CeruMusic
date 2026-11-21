import { BrowserWindow, ipcMain, type IpcMainInvokeEvent } from 'electron'
import { randomUUID } from 'crypto'

const pending = new Map<
  string,
  {
    sender: number
    resolve: (value: any) => void
    reject: (error: Error) => void
    timer: ReturnType<typeof setTimeout>
    pluginId: string
  }
>()
let mainWindow: BrowserWindow | undefined
let ready = false

function cancelWindowRequests(sender: number, message: string) {
  for (const [id, entry] of pending) {
    if (entry.sender !== sender) continue
    pending.delete(id)
    clearTimeout(entry.timer)
    entry.reject(new Error(message))
  }
}

/** Only the application's main window may display or answer plugin dialogs. */
export function bindPluginUIWindow(window: BrowserWindow): void {
  mainWindow = window
  ready = false
  // 监听 did-navigate 而非 did-start-navigation：
  // 1) did-start-navigation 在 will-navigate 之前触发，Logto 登录等被 will-navigate
  //    preventDefault() 拦截并外链打开的跳转不会刷新页面，若在 did-start-navigation 置
  //    ready = false，PluginHostBridge 不会重新挂载，ready 会永久卡死在 false。
  // 2) did-navigate 仅在主框架真正提交跨文档导航/重载时触发（hash 路由触发
  //    did-navigate-in-page，iframe 触发 did-frame-navigate），且早于新页面脚本执行。
  window.webContents.on('did-navigate', () => {
    if (mainWindow !== window) return
    ready = false
    cancelWindowRequests(window.webContents.id, '主界面正在重新加载，请重试')
  })
  const sender = window.webContents.id
  window.webContents.on('render-process-gone', () => {
    cancelWindowRequests(sender, '主界面已断开，请重试')
    if (mainWindow === window) ready = false
  })
  window.once('closed', () => {
    cancelWindowRequests(sender, '主界面已关闭')
    if (mainWindow === window) {
      mainWindow = undefined
      ready = false
    }
  })
}

ipcMain.handle('plugin:ui-ready', (event, value: boolean) => {
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents)
    return false
  ready = value === true
  if (!ready) cancelWindowRequests(event.sender.id, '插件界面已断开，请重试')
  return ready
})
ipcMain.handle('plugin:ui-result', (event, result) => {
  const entry = pending.get(result?.id)
  if (!entry || entry.sender !== event.sender.id) return
  pending.delete(result.id)
  clearTimeout(entry.timer)
  result.error ? entry.reject(new Error(String(result.error))) : entry.resolve(result.value)
})

function applicationWindow() {
  return mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined
}

export function assertMainWindowRequest(event: IpcMainInvokeEvent, message: string): void {
  const win = applicationWindow()
  const senderFrame = event.senderFrame
  if (
    !win ||
    event.sender !== win.webContents ||
    !senderFrame ||
    senderFrame.parent !== null
  )
    throw new Error(message)
}

export function assertPluginUIRequest(event: IpcMainInvokeEvent): void {
  assertMainWindowRequest(event, '只有澜音主界面可以操作插件抽屉')
}

export function callPluginUI(pluginId: string, method: string, data: any): Promise<any> {
  const win = applicationWindow()
  if (!win || !ready) return Promise.reject(new Error('请等待澜音主界面加载完成后重试'))
  const id = randomUUID()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id)
      if (!win.isDestroyed()) win.webContents.send('plugin:ui-cancel', { id, pluginId })
      reject(new Error('用户界面请求超时'))
    }, 120000)
    pending.set(id, { sender: win.webContents.id, pluginId, resolve, reject, timer })
    win.webContents.send('plugin:ui', { id, pluginId, method, data })
  })
}

export function cancelPluginUI(pluginId: string): void {
  for (const [id, entry] of pending) {
    if (entry.pluginId !== pluginId) continue
    pending.delete(id)
    clearTimeout(entry.timer)
    applicationWindow()?.webContents.send('plugin:ui-cancel', { id, pluginId })
    entry.reject(new Error('插件已停止'))
  }
}

export function publishPluginSurface(pluginId: string, sessionId: string, state: unknown): void {
  applicationWindow()?.webContents.send('plugin:surface-state', {
    pluginId,
    sessionId,
    state,
    closed: state === undefined
  })
}

export function publishPluginAccountChanged(pluginId: string): void {
  applicationWindow()?.webContents.send('plugin:account-changed', { pluginId })
}

export function pluginChanged(change?: {
  type: 'installed' | 'updated' | 'uninstalled' | 'state-changed'
  pluginId: string
  enabled?: boolean
}): void {
  applicationWindow()?.webContents.send('plugin:changed', change)
}
