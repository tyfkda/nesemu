// For disk image
// https://wiki.nesdev.com/w/index.php/Family_Computer_Disk_System
// https://wiki.nesdev.com/w/index.php/FDS_BIOS

import {FdsAudio} from './fds_audio'
import {Address, Byte} from '../types'
import {IrqType} from '../cpu/cpu'
import {Mapper, MapperOptions} from '../mapper/mapper'
import {MirrorMode} from '../ppu/types'
import {Util} from '../../util/util'
import {IChannel, WaveType} from '../apu'

export const RAM_SIZE = 0xe000 - 0x6000

const Reg = {
  // $402x: write-only registers
  IRQ_RELOAD_L        : 0,
  IRQ_RELOAD_H        : 1,
  IRQ_CTRL            : 2,
  MASTER_IO_ENABLE    : 3,
  WRITE_DATA          : 4,
  FDS_CTRL            : 5,
  EXTERNAL_CONNECTOR_W: 6,
} as const

const Read = {
  // $403x: read-only registers
  DISK_STATUS         : 0,
  READ_DATA           : 1,
  DRIVE_STATUS        : 2,
  EXTERNAL_CONNECTOR_R: 3,
} as const

const enum IrqCtrl {
  REPEAT  = 1 << 0,
  ENABLED = 1 << 1,
}

const enum MasterIoEnable {
  DISK  = 1 << 0,
  SOUND = 1 << 1,
}

const enum FdsCtrl {
  MOTOR_ON                    = 1 << 0,
  TRANSFER_RESET              = 1 << 1,
  READ                        = 1 << 2,
  MIRROR_HORZ                 = 1 << 3,
  CRC_CTRL                    = 1 << 4,
  READ_WRITE_START            = 1 << 6,
  ENABLE_IRQ_WHEN_DRIVE_READY = 1 << 7,
}

const enum DiskStatus {
  TIMER_INTERRUPT     = 1 << 0,
  BYTE_TRANSFER       = 1 << 1,
  READ_WRITE_ENABLE   = 1 << 7,
}

const enum DriveStatus {
  DISK_NOT_INSERTED = 1 << 0,
  DISK_NOT_READY    = 1 << 1,
  DISK_PROTECTED    = 1 << 2,
}

const enum AutoSwapState {
  IDLE,
  WAIT_EJECT_ACK,
  WAIT_INSERT,
}

const CHECK_DISK_HEADER_ADDR = 0xe445
const DISK_ID_OFFSET = 0x0f
const DISK_ID_LENGTH = 10
const AUTO_SWAP_EJECT_TIMEOUT_FRAMES = 180
const AUTO_SWAP_INSERT_DELAY_FRAMES = 60
const AUTO_SWAP_TIGHT_POLL_READS = 4
const AUTO_SWAP_TIGHT_POLL_FRAMES = 20
const AUTO_SWAP_SLOW_POLL_SPAN_FRAMES = 60
const AUTO_SWAP_SLOW_POLL_EVENTS = 3
const AUTO_SWAP_POLL_RESET_GAP_FRAMES = 90
const AUTO_SWAP_RETRY_COOLDOWN_FRAMES = 120

type FdsAutoSwapperOptions = {
  getSideCount: () => number
  getCurrentSide: () => number
  isDiskInserted: () => boolean
  readSideByte: (side: number, addr: number) => Byte | undefined
  readMemory: (adr: Address) => Byte
  eject: () => void
  setSide: (side: number) => void
  resetHead: () => void
}

class FdsAutoSwapper {
  private state = AutoSwapState.IDLE
  private delayFrames = 0
  private driveStatusReadsInFrame = 0
  private tightPollFrames = 0
  private driveStatusPollEvents = 0
  private pollSpanFrames = 0
  private framesSinceLastDriveStatusRead = 0
  private diskAccessedInFrame = false
  private hasAccessedDisk = false
  private slowSwapRetriesWithoutAccess = 0
  private cooldownFrames = 0

  public constructor(private options: FdsAutoSwapperOptions) {}

  public reset(): void {
    this.state = AutoSwapState.IDLE
    this.delayFrames = 0
    this.driveStatusReadsInFrame = 0
    this.tightPollFrames = 0
    this.driveStatusPollEvents = 0
    this.pollSpanFrames = 0
    this.framesSinceLastDriveStatusRead = 0
    this.diskAccessedInFrame = false
    this.hasAccessedDisk = false
    this.slowSwapRetriesWithoutAccess = 0
    this.cooldownFrames = 0
  }

  public onDiskDataAccess(): void {
    this.diskAccessedInFrame = true
    this.hasAccessedDisk = true
    this.slowSwapRetriesWithoutAccess = 0
  }

  public onDriveStatusRead(): void {
    ++this.driveStatusReadsInFrame
    if (this.state === AutoSwapState.WAIT_EJECT_ACK) {
      this.state = AutoSwapState.WAIT_INSERT
      this.delayFrames = AUTO_SWAP_INSERT_DELAY_FRAMES
    }
  }

  public onBiosRead(adr: Address): void {
    if (adr === CHECK_DISK_HEADER_ADDR)
      this.onCheckDiskHeader()
  }

  public onFrame(): void {
    const reads = this.driveStatusReadsInFrame
    const accessed = this.diskAccessedInFrame
    this.driveStatusReadsInFrame = 0
    this.diskAccessedInFrame = false

    const sideCount = this.options.getSideCount()
    if (sideCount <= 1)
      return

    if (this.state === AutoSwapState.WAIT_EJECT_ACK) {
      if (--this.delayFrames <= 0) {
        this.state = AutoSwapState.WAIT_INSERT
        this.delayFrames = AUTO_SWAP_INSERT_DELAY_FRAMES
      }
      return
    }

    if (this.state === AutoSwapState.WAIT_INSERT) {
      if (--this.delayFrames <= 0) {
        this.options.setSide((this.options.getCurrentSide() + 1) % sideCount)
        this.clearPollState()
        this.cooldownFrames = AUTO_SWAP_RETRY_COOLDOWN_FRAMES
      }
      return
    }

    if (!this.options.isDiskInserted() || accessed) {
      this.clearPollState()
      return
    }

    if (this.cooldownFrames > 0)
      --this.cooldownFrames

    if (reads > 0) {
      this.framesSinceLastDriveStatusRead = 0
      ++this.driveStatusPollEvents
      ++this.pollSpanFrames
      this.tightPollFrames = reads >= AUTO_SWAP_TIGHT_POLL_READS ? this.tightPollFrames + 1 : 0
    } else {
      this.tightPollFrames = 0
      if (this.driveStatusPollEvents > 0) {
        ++this.pollSpanFrames
        if (++this.framesSinceLastDriveStatusRead > AUTO_SWAP_POLL_RESET_GAP_FRAMES) {
          this.driveStatusPollEvents = 0
          this.pollSpanFrames = 0
        }
      }
      return
    }

    const tightTrigger = this.tightPollFrames >= AUTO_SWAP_TIGHT_POLL_FRAMES
    const slowTrigger = (this.hasAccessedDisk &&
                         this.cooldownFrames === 0 &&
                         this.slowSwapRetriesWithoutAccess < sideCount &&
                         this.pollSpanFrames >= AUTO_SWAP_SLOW_POLL_SPAN_FRAMES &&
                         this.driveStatusPollEvents >= AUTO_SWAP_SLOW_POLL_EVENTS)
    if (tightTrigger || slowTrigger) {
      if (!tightTrigger)
        ++this.slowSwapRetriesWithoutAccess
      this.options.eject()
      this.clearPollState()
      this.state = AutoSwapState.WAIT_EJECT_ACK
      this.delayFrames = AUTO_SWAP_EJECT_TIMEOUT_FRAMES
    }
  }

  private clearPollState(): void {
    this.state = AutoSwapState.IDLE
    this.tightPollFrames = 0
    this.driveStatusPollEvents = 0
    this.pollSpanFrames = 0
  }

  private matchesDiskId(side: number, expected: Uint8Array): boolean {
    for (let i = 0; i < DISK_ID_LENGTH; ++i) {
      const exp = expected[i]
      if (exp !== 0xff && exp !== this.options.readSideByte(side, DISK_ID_OFFSET + i))
        return false
    }
    return true
  }

  // Intercept FDS BIOS CheckDiskHeader ($E445) to directly switch to the requested disk/side.
  private onCheckDiskHeader(): void {
    const sideCount = this.options.getSideCount()
    if (sideCount <= 1 || !this.options.isDiskInserted())
      return

    const ptr = this.options.readMemory(0x00) | (this.options.readMemory(0x01) << 8)
    // Avoid reading I/O registers ($2000-$5fff) which may have side effects.
    if ((ptr >= 0x2000 && ptr < 0x6000) || ptr + DISK_ID_LENGTH > 0x10000)
      return

    const expected = new Uint8Array(DISK_ID_LENGTH)
    for (let i = 0; i < DISK_ID_LENGTH; ++i)
      expected[i] = this.options.readMemory(ptr + i)

    const currentSide = this.options.getCurrentSide()
    if (this.matchesDiskId(currentSide, expected))
      return

    for (let side = 0; side < sideCount; ++side) {
      if (side !== currentSide && this.matchesDiskId(side, expected)) {
        this.options.setSide(side)
        this.options.resetHead()
        this.clearPollState()
        return
      }
    }
  }
}

// const EXTERNAL_CONNECTOR_R_BATTERY_GOOD = 1 << 7

// Insert CRC info...
function loadFdsImage(image: Uint8Array): Uint8Array[] {
  const SIDE_LENGTH = 65500
  const sides = image.length / SIDE_LENGTH
  const blocks: [number, number][] = []

  const diskSideImages = new Array<Uint8Array>()
  for (let i = 0; i < sides; ++i) {
    const start = i * SIDE_LENGTH
    blocks.length = 0
    let imageLen = 0
    for (let p = 0; p < SIDE_LENGTH; ) {
      const type = image[p + start]
      let len = -1
      switch (type) {
      case 0x01:  len = 56; break
      case 0x02:  len = 2; break
      case 0x03:  len = 16; break
      case 0x04:  len = 1 + ((image[p - 2 + start] << 8) | image[p - 3 + start]); break
      default: break
      }
      if (len <= 0)
        break

      blocks.push([p + start, len])
      imageLen += len
      p += len
    }

    const totalLen = imageLen + blocks.length * 2 + 1
    const sideImage = new Uint8Array(totalLen)
    let dst = 0
    for (const [p, len] of blocks) {
      for (let j = 0; j < len; ++j)
        sideImage[dst + j] = image[p + j]
      dst += len
      sideImage[dst + 0] = sideImage[dst + 1] = 0x00  // Dummy CRC
      dst += 2
    }
    sideImage[dst - 1] = 0  // End of blocks

    diskSideImages.push(sideImage)
  }

  return diskSideImages
}

function serializeSparseArray(array: Array<number> | undefined): string {
  if (array == null)
    return ''

  const len = array.length
  const lines = new Array<string>()
  for (let start = 0; start < len; ) {
    while (start < len && array[start] == undefined)
      ++start
    if (start >= len)
      break
    let i = 0
    for (; i + start < len; ++i) {
      if (array[i + start] == undefined)
        break
    }
    const u8arr = new Uint8Array(array.slice(start, start + i))
    lines.push(`${start}:${Util.convertUint8ArrayToBase64String(u8arr)}`)
    start += i
  }
  return lines.join('\n')
}

export class WrittenData {
  private written: Array<Array<number>>

  constructor() {
    this.initialize()
  }

  public initialize(): void {
    this.written = new Array<Array<number>>()
  }

  public write(side: number, addr: number, data: number): void {
    if (this.written[side] == null)
      this.written[side] = new Array<number>()
    this.written[side][addr] = data
  }

  public erase(side: number, addr: number): void {
    if (this.written[side] != null)
      delete this.written[side][addr]
  }

  public read(side: number, addr: number): number | undefined {
    return this.written[side]?.[addr]
  }

  public serialize(): string[] | null {
    const result = new Array<string>()
    let hasData = false
    for (let side = 0; side < this.written.length; ++side) {
      const serialized = serializeSparseArray(this.written[side])
      result.push(serialized)
      if (serialized.length > 0)
        hasData = true
    }
    return hasData ? result : null
  }

  public deserialize(json: unknown): boolean {
    if (!Array.isArray(json))
      return false
    const newWritten = new Array<Array<number>>()
    for (let side = 0; side < json.length; ++side) {
      const sideStr = json[side]
      if (!sideStr)
        continue
      if (typeof sideStr !== 'string')
        return false
      const sideData = new Array<number>()
      const lines = sideStr.split('\n')
      for (let i = 0; i < lines.length; ++i) {
        const line = lines[i]
        if (line.length === 0)
          continue
        const m = line.match(/^(\d+):(.*)$/)
        if (!m)
          return false
        const start = parseInt(m[1], 10)
        const seq = Util.convertBase64StringToUint8Array(m[2])
        for (let j = 0; j < seq.length; ++j)
          sideData[j + start] = seq[j]
      }
      if (sideData.length > 0)
        newWritten[side] = sideData
    }

    this.written = newWritten
    return true
  }
}

export class FdsMapper extends Mapper {
  private ram = new Uint8Array(RAM_SIZE)
  private regs = new Uint8Array(16)
  private diskSideImages = new Array<Uint8Array>()
  private image?: Uint8Array
  private currentSide = 0

  private headPointer = 0
  private irqCounter = 0
  private timerIrqOccurred = false
  private transferComplete = false
  private endOfHead = true
  private scanningDisk = false
  private gapEnded = false
  private delay = 0
  private readData = 0

  private writtenData = new WrittenData()
  private autoSwapper: FdsAutoSwapper
  private accessingDisk = false

  private audio = new FdsAudio()

  public constructor(private biosData: Uint8Array, options: MapperOptions,
                     readMemory: (adr: Address) => Byte,
                     private onDiskAccessChanged: (accessing: boolean) => void)
  {
    super(options)

    this.autoSwapper = new FdsAutoSwapper({
      getSideCount: () => this.diskSideImages.length,
      getCurrentSide: () => this.currentSide,
      isDiskInserted: () => this.image != null,
      readSideByte: (side, addr) => {
        const sideImage = this.diskSideImages[side]
        if (sideImage == null || addr < 0 || addr >= sideImage.length)
          return undefined
        return this.writtenData.read(side, addr) ?? sideImage[addr]
      },
      readMemory,
      eject: () => this.eject(),
      setSide: side => this.setSide(side),
      resetHead: () => {
        this.headPointer = 0
        this.endOfHead = true
        this.scanningDisk = false
        this.gapEnded = false
      },
    })

    this.options.setChrData(Uint8Array.from([]))
    this.options.setMirrorMode(MirrorMode.HORZ)

    // BIOS ROM
    this.options.setReadMemory(0xe000, 0xffff, adr => {
      this.autoSwapper.onBiosRead(adr)
      return this.biosData[adr - 0xe000]
    })

    // PRG RAM
    this.ram.fill(0xbf)
    this.options.setReadMemory(0x6000, 0xdfff, adr => this.ram[adr - 0x6000])
    this.options.setWriteMemory(0x6000, 0xdfff,
                                (adr, value) => this.ram[adr - 0x6000] = value)

    this.reset()
  }

  public reset(): void {
    this.headPointer = 0
    this.irqCounter = 0
    this.regs.fill(0)
    this.timerIrqOccurred = false
    this.transferComplete = false
    this.readData = 0
    this.endOfHead = true
    this.scanningDisk = false
    this.gapEnded = false
    this.delay = 0
    this.autoSwapper.reset()
    this.updateAccessingDisk()
  }

  public getSram(): Uint8Array | null {
    return this.ram
  }

  public setImage(image: Uint8Array): boolean {
    if (image[0] === 0x46 && image[1] === 0x44 && image[2] === 0x53 && image[3] === 0x1a) {
      // Skip FDS header.
      image = image.subarray(16)
    }
    this.diskSideImages = loadFdsImage(image)
    this.image = this.diskSideImages[0]
    this.currentSide = 0

    this.writtenData.initialize()
    this.autoSwapper.reset()
    this.updateAccessingDisk()

    return true
  }

  public getSideCount(): number {
    return this.diskSideImages.length
  }

  public onHblank(hcount: number): void {
    if (hcount === 0)
      this.autoSwapper.onFrame()

    if ((this.regs[Reg.IRQ_CTRL] & IrqCtrl.ENABLED) !== 0 &&
        (this.regs[Reg.MASTER_IO_ENABLE] & MasterIoEnable.DISK) !== 0) {
      this.irqCounter -= 341 / 3
      if (this.irqCounter <= 0) {
        this.options.requestIrq(IrqType.EXTERNAL)
        this.timerIrqOccurred = true
        if ((this.regs[Reg.IRQ_CTRL] & IrqCtrl.REPEAT) !== 0) {
          const reload = (this.regs[Reg.IRQ_RELOAD_H] << 8) | this.regs[Reg.IRQ_RELOAD_L]
          this.irqCounter = reload > 0 ? this.irqCounter + reload : 0
        } else {
          this.irqCounter = 0
          this.regs[Reg.IRQ_CTRL] &= ~IrqCtrl.ENABLED
        }
      }
    }

    if (this.image == null || (this.regs[Reg.FDS_CTRL] & FdsCtrl.MOTOR_ON) === 0) {
      this.endOfHead = true
      this.scanningDisk = false
      return
    }

    if ((this.regs[Reg.FDS_CTRL] & FdsCtrl.TRANSFER_RESET) !== 0 && !this.scanningDisk) {
      return
    }

    if (this.endOfHead) {
      this.delay = 50000 / 10000  // ?
      this.endOfHead = false
      this.headPointer = 0
      this.gapEnded = false
      return
    }

    if (this.delay > 0) {
      --this.delay
    } else {
      this.scanningDisk = true

      let needIrq = (this.regs[Reg.FDS_CTRL] & FdsCtrl.ENABLE_IRQ_WHEN_DRIVE_READY) !== 0

      if ((this.regs[Reg.FDS_CTRL] & FdsCtrl.READ) !== 0) {
        let diskData = this.writtenData.read(this.currentSide, this.headPointer)
        if (diskData == null)
          diskData = this.image[this.headPointer]
        if ((this.regs[Reg.FDS_CTRL] & FdsCtrl.READ_WRITE_START) === 0) {
          this.gapEnded = false
        } else if (diskData !== 0 && !this.gapEnded) {
          this.gapEnded = true
          needIrq = false
        }

        if (this.gapEnded) {
          this.transferComplete = true
          this.readData = diskData
          ++this.headPointer
          if (this.headPointer >= this.image!.length) {
            this.regs[Reg.FDS_CTRL] &= ~FdsCtrl.MOTOR_ON
            this.updateAccessingDisk()
          }
          if (needIrq) {
            this.options.requestIrq(IrqType.FDS)
          }
        }
      } else {
        if ((this.regs[Reg.FDS_CTRL] & FdsCtrl.CRC_CTRL) === 0) {
          this.transferComplete = true
          if ((this.regs[Reg.FDS_CTRL] & FdsCtrl.READ_WRITE_START) !== 0) {
            const diskData = this.regs[Reg.WRITE_DATA]
            this.writeDataToDisk(diskData)
          }
          if (needIrq) {
            this.options.requestIrq(IrqType.FDS)
          }
        }

        this.gapEnded = false
      }
    }
  }

  public eject(): void {
    delete this.image
    this.headPointer = 0
    this.updateAccessingDisk()
  }

  public setSide(side: number): void {
    this.currentSide = side % this.diskSideImages.length
    this.image = this.diskSideImages[this.currentSide]
    this.updateAccessingDisk()
    // this.reset()
  }

  public save(): object {
    const written = this.writtenData.serialize()
    return super.save({
      ram: Util.convertUint8ArrayToBase64String(this.ram),
      written: written != null ? JSON.stringify(written) : null,
    })
  }

  public load(saveData: any): void {
    super.load(saveData)
    const ram = Util.convertBase64StringToUint8Array(saveData.ram)
    if (saveData.written != null) {
      const parsed = typeof saveData.written === 'string'
        ? JSON.parse(saveData.written)
        : saveData.written
      this.writtenData.deserialize(parsed)
    } else {
      this.writtenData.initialize()
    }
    this.ram = ram
  }

  public writeBack(): string[] | null {
    if (this.diskSideImages.length === 0)
      return null
    return this.writtenData.serialize()
  }

  public readWrittenData(obj: unknown): void {
    this.writtenData.deserialize(obj)
  }

  public readDiskReg(adr: Address): Byte {
    const reg = (adr - 0x4030) | 0
    switch (reg) {
    case Read.DISK_STATUS:
      {
        let val = 0
        if (this.timerIrqOccurred) {
          val |= DiskStatus.TIMER_INTERRUPT
          this.timerIrqOccurred = false
        }
        if (this.image != null) {
          val |= DiskStatus.READ_WRITE_ENABLE
          if (this.transferComplete) {
            val |= DiskStatus.BYTE_TRANSFER
            this.transferComplete = false
          }
        }
        this.options.clearIrqRequest(IrqType.EXTERNAL)
        this.options.clearIrqRequest(IrqType.FDS)
        return val
      }
    case Read.READ_DATA:
      {
        this.autoSwapper.onDiskDataAccess()
        const result = this.readData
        this.transferComplete = false
        this.options.clearIrqRequest(IrqType.FDS)
        return result
      }
    case Read.DRIVE_STATUS:
      {
        this.autoSwapper.onDriveStatusRead()
        let val = (DriveStatus.DISK_NOT_INSERTED | DriveStatus.DISK_NOT_READY |
                   DriveStatus.DISK_PROTECTED)
        if (this.image != null) {
          val = 0
          if (!this.scanningDisk)
            val |= DriveStatus.DISK_NOT_READY
        }
        return val
      }
    case Read.EXTERNAL_CONNECTOR_R:
      return this.regs[Reg.EXTERNAL_CONNECTOR_W] | 0x80
    default:
      break
    }
    return 0
  }

  public writeDiskReg(adr: Address, value: Byte): void {
    const reg = (adr - 0x4020) | 0
    this.regs[reg] = value

    switch (reg) {
    case Reg.IRQ_CTRL:
      if ((this.regs[Reg.MASTER_IO_ENABLE] & MasterIoEnable.DISK) === 0) {
        this.regs[Reg.IRQ_CTRL] = 0
        break
      }
      if ((value & IrqCtrl.ENABLED) !== 0) {
        this.irqCounter = (this.regs[Reg.IRQ_RELOAD_H] << 8) | this.regs[Reg.IRQ_RELOAD_L]
      } else {
        this.irqCounter = 0
        this.timerIrqOccurred = false
        this.options.clearIrqRequest(IrqType.EXTERNAL)
      }
      break
    case Reg.MASTER_IO_ENABLE:
      if ((value & MasterIoEnable.DISK) === 0) {
        this.irqCounter = 0
        this.timerIrqOccurred = false
        this.options.clearIrqRequest(IrqType.EXTERNAL)
        this.options.clearIrqRequest(IrqType.FDS)
      }
      break
    case Reg.WRITE_DATA:
      this.autoSwapper.onDiskDataAccess()
      this.transferComplete = false
      this.options.clearIrqRequest(IrqType.FDS)
      break
    case Reg.FDS_CTRL:
      this.options.setMirrorMode(
        (value & FdsCtrl.MIRROR_HORZ) !== 0 ? MirrorMode.HORZ : MirrorMode.VERT)
      if ((value & FdsCtrl.MOTOR_ON) === 0) {
        this.endOfHead = true
        this.scanningDisk = false
      }
      this.updateAccessingDisk()
      this.options.clearIrqRequest(IrqType.FDS)
      break
    default:
      break
    }
  }

  public getExtraChannelWaveTypes(): WaveType[]|null {
    return this.audio.getExtraChannelWaveTypes()
  }

  public getSoundChannel(ch: number): IChannel {
    return this.audio.getSoundChannel(ch)
  }

  public readAudio(adr: Address): Byte {
    return this.isSoundEnable() ? this.audio.read(adr) : 0x00
  }

  public writeAudio(adr: Address, value: Byte): void {
    if (this.isSoundEnable())
      this.audio.write(adr, value)
  }

  private isSoundEnable(): boolean {
    return (this.regs[Reg.MASTER_IO_ENABLE] & MasterIoEnable.SOUND) !== 0
  }

  private writeDataToDisk(data: Byte): void {
    if (this.headPointer < 2 || this.headPointer >= this.image!.length) {
      console.error(`Illegal disk write: out of head range: ${this.headPointer}`)
    } else {
      const addr = this.headPointer - 2
      if (data === this.image![addr]) {
        this.writtenData.erase(this.currentSide, addr)
      } else {
        this.writtenData.write(this.currentSide, addr, data)
      }
    }

    ++this.headPointer
    if (this.headPointer >= this.image!.length) {
      this.regs[Reg.FDS_CTRL] &= ~FdsCtrl.MOTOR_ON
      this.updateAccessingDisk()
    }
  }

  private updateAccessingDisk(): void {
    const ctrl = this.regs[Reg.FDS_CTRL]
    const accessing = (this.image != null &&
                       (ctrl & FdsCtrl.MOTOR_ON) !== 0 &&
                       (ctrl & FdsCtrl.TRANSFER_RESET) === 0 &&
                       (ctrl & (FdsCtrl.READ_WRITE_START | FdsCtrl.ENABLE_IRQ_WHEN_DRIVE_READY)) !== 0)
    if (accessing !== this.accessingDisk) {
      this.accessingDisk = accessing
      this.onDiskAccessChanged(accessing)
    }
  }
}
