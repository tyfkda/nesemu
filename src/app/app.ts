import {Nes, NesEvent} from '../nes/nes'
import {ICartridge, Cartridge} from '../nes/cartridge'
import {Keyboard} from '../nes/peripheral/keyboard'

import {AppEvent} from './app_event'
import {AudioManagerForBrowser} from './audio_manager_for_browser'
import {IDeltaModulationChannel, INoiseChannel, IPulseChannel, WaveType} from '../nes/apu'
import {DomUtil} from '../util/dom_util'
import {Fds} from '../nes/fds/fds'
import {GlobalSetting} from './global_setting'
import {ScreenWnd} from './screen_wnd'
import {StorageUtil} from '../util/storage_util'
import {Util} from '../util/util'
import {WindowManager} from '../wnd/window_manager'
import {Wnd} from '../wnd/wnd'

import * as Pubsub from '../util/pubsub'

const MAX_ELAPSED_TIME = 1000 / 15
const FDS_FAST_FORWARD_SCALE = 10

function sramKey(fileName: string): string {
  return `sram/${fileName}`
}

function diskImageKey(fileName: string): string {
  return `disk/${fileName}`
}

function extractTitleFromFileName(fileName: string): string {
  const m = fileName.match(/^(.*?)(\s*\(.*\))?\.\w+$/)
  return m ? m[1] : fileName
}

export class Option {
  public fileName?: string
  public title?: string
  public centerX?: number
  public centerY?: number
  public onClosed?: (app: App) => void
}

export class App {
  protected destroying = false
  protected isPaused = false
  protected cartridge: ICartridge
  protected audioManager: AudioManagerForBrowser
  protected channelVolumes: Float32Array
  protected stream = new AppEvent.Stream()
  protected subscription: Pubsub.Subscription

  protected prgBanks = new Int32Array([0, 1, -2, -1])
  protected prgBanksLast = new Int32Array([0, 1, -2, -1])

  protected fileName: string
  protected title: string
  protected screenWnd: ScreenWnd

  protected fds?: Fds
  protected extraTimeScale = 1

  public static create(wndMgr: WindowManager, option: Option, nes: Nes): App {
    return new App(wndMgr, option, nes)
  }

  protected constructor(protected wndMgr: WindowManager, protected option: Option, protected nes: Nes, noDefault?: boolean) {
    const screenWnd = new ScreenWnd(this.wndMgr, this, this.nes, this.stream)
    this.screenWnd = screenWnd
    this.fileName = option.fileName || 'NES'
    this.title = option.title || 'NES'
    this.screenWnd.setTitle(this.title)

    this.subscription = this.stream
      .subscribe(this.handleAppEvent.bind(this))

    const size = this.screenWnd.getWindowSize()
    const x = Util.clamp((option.centerX || 0) - size.width / 2,
                         0, window.innerWidth - size.width - 1)
    const y = Util.clamp((option.centerY || 0) - size.height / 2,
                         0, window.innerHeight - size.height - 1)
    this.screenWnd.setPos(x, y)

    if (noDefault)
      return

    window.app = this  // Put app into global.
    this.nes.setEventCallback((event: NesEvent, param?: any) => {
      switch (event) {
      case NesEvent.VBlank:
        this.onVblank(param as number)
        break
      case NesEvent.PrgBankChange:
        {
          const value: number = param
          const bank = (value >> 8) & 3
          const page = value & 0xff
          this.prgBanks[bank] = page
        }
        break
      }
    })
    this.nes.setBreakPointCallback(() => this.onBreakPoint())

    if (GlobalSetting.maximize) {
      this.screenWnd.maximize()
    } else if (GlobalSetting.clientWidth > 256 && GlobalSetting.clientHeight > 240) {
      this.screenWnd.setClientSize(GlobalSetting.clientWidth, GlobalSetting.clientHeight)
    }
  }

  public loadRom(romData: Uint8Array): string|null {
    if (!Cartridge.isRomValid(romData))
      return 'Invalid format'

    const cartridge = new Cartridge(romData)
    if (!Nes.isMapperSupported(cartridge.mapperNo))
      return `Mapper ${cartridge.mapperNo} not supported`

    this.cartridge = cartridge
    this.nes.setCartridge(cartridge)

    this.loadSram()

    this.setupAudioManager()

    this.nes.reset()
    this.screenWnd.getContentHolder().focus()

    // Set up keyboard.
    const romHash = cartridge.calcHashValue()
    switch (romHash) {
    case '2ba1dbbb774118eb903465f8e66f92a2':  // Family BASIC v3
    case 'b6fd590c5e833e3ab6b8462e40335842':  // Family BASIC v2.1a
    case 'fc1668b428b5012e61e2de204164f24c':  // Family BASIC v2.0a
      this.screenWnd.setKeyboard(new Keyboard())
      break
    default: break
    }

    return null
  }

  public bootDiskBios(biosData: Uint8Array): boolean {
    this.fds = new Fds(biosData, this.nes,
                       accessing => this.setExtraTimeScale(accessing ? FDS_FAST_FORWARD_SCALE : 1))
    this.cartridge = this.fds.getCartridge()

    this.setupAudioManager()

    this.nes.reset()
    this.nes.getCpu().pause(false)
    this.screenWnd.getContentHolder().focus()

    return true
  }

  public setDiskImage(diskData: Uint8Array, fileName?: string): boolean {
    if (this.fds == null)
      return false
    if (fileName != null) {
      this.fileName = fileName
      this.title = extractTitleFromFileName(fileName)
      this.screenWnd.setTitle(this.title)
    }
    const result = this.fds.setImage(diskData)
    if (result) {
      this.loadWrittenDiskImage()
      this.wndMgr.moveToTop(this.screenWnd)
    }
    return result
  }

  public close(): void {
    this.screenWnd.close()
  }

  public saveData(): boolean {
    const saveData = this.nes.save()
    const result = StorageUtil.putObject(this.fileName, saveData)
    if (result && StorageUtil.hasKey(this.title))  // Migrate old key.
      StorageUtil.removeKey(this.title)
    return result
  }

  public async saveDataAs(): Promise<FileSystemFileHandle|null> {
    const paused = this.nes.getCpu().isPaused()
    if (!paused)
      this.stream.triggerPause()
    try {
      const saveData = JSON.stringify(this.nes.save())
      const filename = `${this.title}.sav`
      const fileHandle = await DomUtil.downloadOrSaveToFile(saveData, filename, 'Game status', 'application/json', '.sav')
      if (fileHandle != null)
        this.wndMgr.showSnackbar(`Data saved: ${filename}`, {type: 'success'})
      return fileHandle
    } catch (e: any) {
      if (e.name !== 'AbortError') {
        console.error(e)
        this.wndMgr.showSnackbar(`Failed: ${e.toString()}`)
      }
      return null
    } finally {
      if (!paused)
        this.stream.triggerRun()
    }
  }

  public async saveDataTo(fileHandle: FileSystemFileHandle): Promise<void> {
    const paused = this.nes.getCpu().isPaused()
    if (!paused)
      this.stream.triggerPause()
    try {
      const saveData = JSON.stringify(this.nes.save())
      const writable = await fileHandle.createWritable()
      await writable.write(saveData)
      await writable.close()
      this.wndMgr.showSnackbar(`Data saved to: ${fileHandle.name}`, {type: 'success'})
    } catch (e: any) {
      if (e.name !== 'AbortError') {
        console.error(e)
        this.wndMgr.showSnackbar(`Failed: ${e.toString()}`)
      }
    } finally {
      if (!paused)
        this.stream.triggerRun()
    }
  }

  public hasSaveData(): boolean {
    return (StorageUtil.hasKey(this.fileName) ||
            StorageUtil.hasKey(this.title))  // Old key.
  }

  public loadData(): boolean {
    const key = this.fileName
    let saveData = StorageUtil.getObject(key)
    if (saveData == null) {
      const oldKey = this.title
      saveData = StorageUtil.getObject(oldKey)  // Load from old key.
      if (saveData != null) {
        StorageUtil.putObject(key, saveData)
        StorageUtil.removeKey(oldKey)
      }
    }
    if (saveData != null) {
      try {
        this.nes.load(saveData)
        return true
      } catch (e) {
        console.error(e)
        this.wndMgr.showSnackbar('Error: Load data failed')
        return false
      }
    } else {
      this.wndMgr.showSnackbar(`No save data for "${this.title}"`)
      return false
    }
  }

  public async loadDataFromFile(): Promise<FileSystemFileHandle|null> {
    const paused = this.nes.getCpu().isPaused()
    if (!paused)
      this.stream.triggerPause()
    try {
      const accept = {'application/binary': '.sav'}
      const fileHandle = await DomUtil.pickOpenFile(accept, 'Game data')
      let file: File|null = null
      if (fileHandle) {
        file = await fileHandle.getFile()
      } else {
        // No file picker: Try open file.
        const fileList = await DomUtil.openFile('.sav', 'application/binary')
        if (fileList && fileList.length > 0)
          file = fileList[0]
      }
      if (file != null) {
        const binary = await file.arrayBuffer()
        this.loadDataFromBinary(new Uint8Array(binary))
      }
      return fileHandle
    } catch (e: any) {
      if (e?.name !== 'AbortError') {
        console.error(e)
        this.wndMgr.showSnackbar(`Failed: ${e?.toString()}`)
      }
    } finally {
      if (!paused)
        this.stream.triggerRun()
      else
        this.render()
    }
    return null
  }

  public loadDataFromBinary(binary: Uint8Array): void {
    try {
      const json = new TextDecoder().decode(binary)
      const saveData = JSON.parse(json)
      this.nes.load(saveData)
    } catch (e) {
      console.error(e)
      this.wndMgr.showSnackbar('Error: Load data failed')
    }
  }

  public setupAudioManager(): void {
    if (this.audioManager == null) {
      this.audioManager = new AudioManagerForBrowser()
    } else {
      this.audioManager.releaseAllChannels()
    }
    this.audioManager.setCartridge(this.cartridge)

    const waveTypes = this.nes.getChannelWaveTypes()
    for (const type of waveTypes) {
      this.audioManager.addChannel(type)
    }

    if (this.channelVolumes == null || this.channelVolumes.length !== waveTypes.length) {
      this.channelVolumes = new Float32Array(waveTypes.length)
      this.channelVolumes.fill(1)
    }
  }

  public isTop(): boolean {
    return this.screenWnd.isTop()
  }

  public destroy(): void {
    if (this.destroying)
      return
    this.saveSram()
    this.cleanUp()
    if (this.option.onClosed)
      this.option.onClosed(this)
  }

  protected loadSram(): void {
    const key = sramKey(this.fileName)
    let sram = StorageUtil.getObject(key)
    if (sram == null) {
      const oldKey = sramKey(this.title)
      sram = StorageUtil.getObject(oldKey)  // Load from old key.
      if (sram == null)
        return
      // Sram is auto saved on destroy, so do nothing here.
    }
    this.nes.loadSram(sram)
  }

  protected saveSram(): void {
    const sram = this.nes.saveSram()
    if (sram != null) {
      const key = sramKey(this.fileName)
      const result = StorageUtil.putObject(key, sram)
      if (result) {
        const oldKey = sramKey(this.title)
        if (StorageUtil.hasKey(oldKey))  // Migrate old key.
          StorageUtil.removeKey(oldKey)
      }
    }

    this.saveWrittenDiskImage()
  }

  protected saveWrittenDiskImage(): void {
    if (this.fds == null || !this.fds.hasDiskImage())
      return
    const diskImage = this.fds.writeBack()
    const key = diskImageKey(this.fileName)
    if (diskImage != null) {
      StorageUtil.putObject(key, diskImage)
    } else if (StorageUtil.hasKey(key)) {
      StorageUtil.removeKey(key)
    }
  }

  protected loadWrittenDiskImage(): void {
    const key = diskImageKey(this.fileName)
    const diskImage = StorageUtil.getObject(key)
    if (diskImage != null) {
      this.fds?.readWrittenData(diskImage)
    }
  }


  protected cleanUp(): void {
    this.destroying = true
    if (this.audioManager)
      this.audioManager.release()

    this.subscription.unsubscribe()
  }

  protected handleAppEvent(type: AppEvent.Type, param?: any): void {
    switch (type) {
    case AppEvent.Type.UPDATE:
      if (!this.isPaused) {
        const elapsed = param as number
        this.update(elapsed)
      }
      break
    case AppEvent.Type.RUN:
      this.nes.getCpu().pause(false)
      break
    case AppEvent.Type.PAUSE:
      this.nes.getCpu().pause(true)
      this.muteAudio()
      break
    case AppEvent.Type.STEP:
      this.nes.runMilliseconds(0)
      break
    case AppEvent.Type.RESET:
      this.nes.reset()
      break
    case AppEvent.Type.PAUSE_APP:
      this.isPaused = true
      this.muteAudio()
      break
    case AppEvent.Type.RESUME_APP:
      this.isPaused = false
      break
    case AppEvent.Type.CLOSE_WND:
      {
        const wnd = param as Wnd
        if (wnd === this.screenWnd)
          this.destroy()
      }
      break
    case AppEvent.Type.ENABLE_AUDIO_CHANNEL:
    case AppEvent.Type.DISABLE_AUDIO_CHANNEL:
      {
        const ch = param as number
        const enable = type === AppEvent.Type.ENABLE_AUDIO_CHANNEL
        this.channelVolumes[ch] = enable ? 1.0 : 0.0
      }
      break
    default:
      break
    }
  }

  protected onVblank(leftV: number): void {
    if (leftV < 1)
      this.render()
    this.updateAudio()

    this.prgBanksLast.set(this.prgBanks)
  }

  protected onBreakPoint(): void {
    this.stream.triggerBreakPoint()
  }

  protected update(elapsedTime: number): void {
    if (this.nes.getCpu().isPaused())
      return

    for (let i = 0; i < 2; ++i) {
      const pad = this.screenWnd.getPadStatus(i)
      this.nes.setPadStatus(i, pad)
    }

    const et = Math.min(elapsedTime, MAX_ELAPSED_TIME) * GlobalSetting.emulationSpeed * this.screenWnd.getTimeScale() * this.extraTimeScale

    this.nes.runMilliseconds(et)
  }

  protected setExtraTimeScale(scale: number): void {
    this.extraTimeScale = scale
  }

  protected render(): void {
    this.stream.triggerRender()
  }

  protected sendPrgBankChanges(): void {
    for (let bank = 0; bank < 4; ++bank) {
      const page = this.prgBanks[bank]
      if (page !== this.prgBanksLast[bank])
        this.audioManager.onPrgBankChange(bank, page)
    }
  }

  protected updateAudio(): void {
    const audioManager = this.audioManager
    if (audioManager == null)
      return

    this.sendPrgBankChanges()

    const waveTypes = this.nes.getChannelWaveTypes()
    for (let ch = 0; ch < waveTypes.length; ++ch) {
      const channel = this.nes.getSoundChannel(ch)
      const enabled = channel.isEnabled()
      audioManager.setChannelEnable(ch, enabled)
      if (!enabled)
        continue

      const volume = channel.getVolume() * this.channelVolumes[ch]
      audioManager.setChannelVolume(ch, volume)
      if (volume > 0) {
        switch (waveTypes[ch]) {
        case WaveType.PULSE:
          {
            const pulse = channel as unknown as IPulseChannel
            audioManager.setChannelDutyRatio(ch, pulse.getDutyRatio())
          }
          // Fallthrough
        case WaveType.TRIANGLE:
        case WaveType.SAWTOOTH:
          audioManager.setChannelFrequency(ch, channel.getFrequency())
          break
        case WaveType.NOISE:
          {
            const noise = channel as unknown as INoiseChannel
            const [period, mode] = noise.getNoisePeriod()
            audioManager.setChannelPeriod(ch, period, mode)
          }
          break
        case WaveType.DMC:
          {
            const dmc = channel as unknown as IDeltaModulationChannel
            audioManager.setChannelDmcWrite(ch, dmc.getWriteBuf())
          }
          break
        }
      }
    }
  }

  protected muteAudio(): void {
    this.audioManager.muteAll()
  }
}
