// VRC3
// http://wiki.nesdev.com/w/index.php/VRC3

import {IrqType} from '../cpu/cpu'
import {Mapper, MapperOptions} from './mapper'

export class Mapper073 extends Mapper {
  private prgBank = 0
  private irqEnable = false
  private irqEnableAfter = false
  private irqMode8Bit = false
  private irqValue = 0
  private irqCounter = 0

  public static create(options: MapperOptions): Mapper {
    return new Mapper073(options)
  }

  constructor(options: MapperOptions) {
    super(options, 0x2000)

    const BANK_BIT = 14
    const prgCount = options.cartridge!.prgRom.byteLength >> BANK_BIT
    this.setPrgBank(0)
    this.options.setPrgBank(2, (prgCount - 1) * 2)
    this.options.setPrgBank(3, (prgCount - 1) * 2 + 1)

    // PRG ROM bank
    this.options.setWriteMemory(0xf000, 0xffff, (_adr, value) => {
      this.setPrgBank((value & 0x07) << 1)
    })

    // IRQ Latch 0, 1
    this.options.setWriteMemory(0x8000, 0x9fff, (adr, value) => {
      if (adr < 0x9000)
        this.irqValue = (this.irqValue & 0xfff0) | (value & 0x0f)
      else
        this.irqValue = (this.irqValue & 0xff0f) | ((value & 0x0f) << 4)
    })
    // IRQ Latch 2, 3
    this.options.setWriteMemory(0xa000, 0xbfff, (adr, value) => {
      if (adr < 0xb000)
        this.irqValue = (this.irqValue & 0xf0ff) | ((value & 0x0f) << 8)
      else
        this.irqValue = (this.irqValue & 0x0fff) | ((value & 0x0f) << 12)
    })

    this.options.setWriteMemory(0xc000, 0xdfff, (adr, value) => {
      if (adr < 0xd000) {
        // IRQ Control
        this.irqMode8Bit = (value & 4) !== 0
        this.irqEnable = (value & 2) !== 0
        this.irqEnableAfter = (value & 1) !== 0
        if (this.irqEnable)
          this.irqCounter = this.irqValue
        this.options.clearIrqRequest(IrqType.EXTERNAL)
      } else {
        // IRQ Acknowledge
        this.irqEnable = this.irqEnableAfter
        this.options.clearIrqRequest(IrqType.EXTERNAL)
      }
    })
  }

  public reset(): void {
    this.irqEnable = false
    this.irqEnableAfter = false
    this.irqMode8Bit = false
    this.irqValue = this.irqCounter = 0
  }

  public save(): object {
    return super.save({
      prgBank: this.prgBank,
      irqEnable: this.irqEnable,
      irqEnableAfter: this.irqEnableAfter,
      irqMode8Bit: this.irqMode8Bit,
      irqValue: this.irqValue,
      irqCounter: this.irqCounter,
    })
  }

  public load(saveData: any): void {
    super.load(saveData)
    this.irqEnable = saveData.irqEnable
    this.irqEnableAfter = saveData.irqEnableAfter ?? false
    this.irqMode8Bit = saveData.irqMode8Bit ?? false
    this.irqValue = saveData.irqValue
    this.irqCounter = saveData.irqCounter

    this.setPrgBank(saveData.prgBank)
  }

  public onHblank(_hcount: number): void {
    if (!this.irqEnable)
      return

    if (this.irqMode8Bit) {
      let lo = (this.irqCounter & 0xff) + (341 / 3)
      while (lo >= 0x100) {
        lo = lo - 0x100 + (this.irqValue & 0xff)
        this.options.requestIrq(IrqType.EXTERNAL)
      }
      this.irqCounter = (this.irqCounter & 0xff00) | (lo & 0xff)
    } else {
      let c = this.irqCounter + (341 / 3)
      while (c >= 0x10000) {
        c = c - 0x10000 + this.irqValue
        this.options.requestIrq(IrqType.EXTERNAL)
      }
      this.irqCounter = c
    }
  }

  private setPrgBank(prgBank: number): void {
    this.prgBank = prgBank
    this.options.setPrgBank(0, prgBank)
    this.options.setPrgBank(1, prgBank + 1)
  }
}
