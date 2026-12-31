// VRC4e
// http://wiki.nesdev.com/w/index.php/INES_Mapper_023

import {IrqType} from '../cpu/cpu'
import {Mapper, MapperOptions} from './mapper'
import {MirrorMode} from '../ppu/types'

const IRQ_ENABLE_AFTER = 1 << 0
const IRQ_ENABLE = 1 << 1
const IRQ_MODE = 1 << 2

const kMirrorTable = [MirrorMode.VERT, MirrorMode.HORZ, MirrorMode.SINGLE0, MirrorMode.SINGLE1]

class Mapper023Base extends Mapper {
  private prgBankMode = 0
  private prgReg0 = 0
  private prgBank = new Array<number>(4).fill(0)
  private chrBank = new Array<number>(8).fill(0)
  private irqControl = 0
  private irqLatch = 0
  private irqCounter = 0

  constructor(options: MapperOptions, decodeReg: (adr: number) => number) {
    super(options, 0x2000)

    const BANK_BIT = 13
    const prgCount = options.cartridge!.prgRom.byteLength >> BANK_BIT

    this.setPrgBank(0, 0)
    this.setPrgBank(1, 1)
    this.setPrgBank(2, prgCount - 2)
    this.setPrgBank(3, prgCount - 1)

    // PRG ROM bank
    this.options.setWriteMemory(0x8000, 0x9fff, (adr, value) => {
      if (adr < 0x9000) {
        this.prgReg0 = value & 0x1f
        if (this.prgBankMode === 0)
          this.setPrgBank(0, this.prgReg0)
        else
          this.setPrgBank(2, this.prgReg0)
      } else {
        const reg = decodeReg(adr)
        if (reg === 0 || reg === 2) {  // Mirroring Control.
          const mirrorMode = value & 3
          this.options.setMirrorMode(kMirrorTable[mirrorMode])
        } else if (reg === 4 || reg === 6) {  // PRG Swap Mode control.
          this.prgBankMode = (value >> 1) & 1
          if (this.prgBankMode === 0) {
            this.setPrgBank(0, this.prgReg0)
            this.setPrgBank(2, prgCount - 2)
          } else {
            this.setPrgBank(0, prgCount - 2)
            this.setPrgBank(2, this.prgReg0)
          }
        }
      }
    })
    this.options.setWriteMemory(0xa000, 0xbfff, (adr, value) => {
      if (adr < 0xb000) {
        this.setPrgBank(1, value & (prgCount - 1))
      } else {
        const reg = decodeReg(adr)
        if (reg === 0) {  // CHR Select 0
          this.setChrBankOffset(0, (this.chrBank[0] & ~0x0f) | (value & 0x0f))
        } else if (reg === 2) {
          this.setChrBankOffset(0, (this.chrBank[0] & ~0x1f0) | ((value & 0x1f) << 4))
        } else if (reg === 4) {  // CHR Select 1
          this.setChrBankOffset(1, (this.chrBank[1] & ~0x0f) | (value & 0x0f))
        } else if (reg === 6) {
          this.setChrBankOffset(1, (this.chrBank[1] & ~0x1f0) | ((value & 0x1f) << 4))
        }
      }
    })
    this.options.setWriteMemory(0xc000, 0xffff, (adr, value) => {
      if (adr < 0xf000) {  // CHR Select 2...7
        const reg = decodeReg(adr)
        let ofs: number, hi = false
        switch (reg) {
        case 0:
          ofs = 0
          break
        case 2:
          ofs = 0
          hi = true
          break
        case 4:
          ofs = 1
          break
        case 6:
          ofs = 1
          hi = true
          break
        default:
          return
        }
        const bank = ((adr & 0x3000) >> 11) + 2 + ofs
        let newValue: number
        if (hi)
          newValue = (this.chrBank[bank] & ~0x1f0) | ((value & 0x1f) << 4)
        else
          newValue = (this.chrBank[bank] & ~0x0f) | (value & 0x0f)
        this.setChrBankOffset(bank, newValue)
      } else {  // IRQ
        const reg = decodeReg(adr)
        switch (reg) {
        case 0:  // IRQ Latch: low 4 bits
          this.irqLatch = (this.irqLatch & ~0x0f) | (value & 0x0f)
          break
        case 2:  // IRQ Latch: high 4 bits
          this.irqLatch = (this.irqLatch & ~0xf0) | ((value & 0x0f) << 4)
          break
        case 4:  // IRQ Control
          this.irqControl = value
          if ((this.irqControl & IRQ_ENABLE) !== 0) {
            this.irqCounter = this.irqLatch
          }
          this.options.clearIrqRequest(IrqType.EXTERNAL)
          break
        case 6:  // IRQ Acknowledge
          // Copy to enable
          {
            const ea = this.irqControl & IRQ_ENABLE_AFTER
            this.irqControl = (this.irqControl & ~IRQ_ENABLE) | (ea << 1)
            this.options.clearIrqRequest(IrqType.EXTERNAL)
          }
          break
        }
      }
    })
  }

  public reset(): void {
    this.irqControl = 0
    this.irqLatch = this.irqCounter = 0
  }

  public save(): object {
    return super.save({
      prgBankMode: this.prgBankMode,
      prgReg0: this.prgReg0,
      prgBank: this.prgBank,
      chrBank: this.chrBank,
      irqControl: this.irqControl,
      irqLatch: this.irqLatch,
      irqCounter: this.irqCounter,
    })
  }

  public load(saveData: any): void {
    super.load(saveData)
    this.prgBankMode = saveData.prgBankMode
    this.prgReg0 = saveData.prgReg0 ?? saveData.prgBank[this.prgBankMode === 0 ? 0 : 2]
    this.irqControl = saveData.irqControl
    this.irqLatch = saveData.irqLatch
    this.irqCounter = saveData.irqCounter

    for (let i = 0; i < 4; ++i)
      this.setPrgBank(i, saveData.prgBank[i])
    for (let i = 0; i < 8; ++i)
      this.setChrBankOffset(i, saveData.chrBank[i])
  }

  public onHblank(_hcount: number): void {
    if ((this.irqControl & IRQ_ENABLE) !== 0) {
      let c = this.irqCounter
      if ((this.irqControl & IRQ_MODE) === 0) {  // scanline mode
        c += 1
        if (c >= 256) {
          c = this.irqLatch
          this.options.requestIrq(IrqType.EXTERNAL)
        }
      } else {  // cycle mode
        c += 341 / 3
        while (c >= 256) {
          c = c - 256 + this.irqLatch
          this.options.requestIrq(IrqType.EXTERNAL)
        }
      }
      this.irqCounter = c
    }
  }

  private setPrgBank(bank: number, value: number): void {
    this.prgBank[bank] = value
    this.options.setPrgBank(bank, value)
  }

  private setChrBankOffset(bank: number, value: number): void {
    this.chrBank[bank] = value
    this.options.setChrBankOffset(bank, value)
  }
}

export class Mapper023 extends Mapper023Base {
  public static create(options: MapperOptions): Mapper {
    return new Mapper023(options)
  }

  constructor(options: MapperOptions) {
    // VRC2b/VRC4f (A1, A0) and VRC4e (A3, A2)
    super(options, adr => {
      const a0 = (adr & 1) | ((adr >> 2) & 1)
      const a1 = ((adr >> 1) & 1) | ((adr >> 3) & 1)
      return (a1 << 2) | (a0 << 1)
    })
  }
}

export class Mapper025 extends Mapper023Base {
  public static create(options: MapperOptions): Mapper {
    return new Mapper025(options)
  }

  constructor(options: MapperOptions) {
    // VRC2c/VRC4b (A0, A1) and VRC4d (A2, A3)
    super(options, adr => {
      const a0 = ((adr >> 1) & 1) | ((adr >> 3) & 1)
      const a1 = (adr & 1) | ((adr >> 2) & 1)
      return (a1 << 2) | (a0 << 1)
    })
  }
}
