// AxROM

import {Mapper, MapperOptions} from './mapper'
import {MirrorMode} from '../ppu/types'

const kMirrorTable = [MirrorMode.SINGLE0, MirrorMode.SINGLE1]

export class Mapper007 extends Mapper {
  private bank = 0
  private mirrorPage = 0

  public static create(options: MapperOptions): Mapper {
    return new Mapper007(options)
  }

  constructor(options: MapperOptions) {
    super(options)

    this.applyBank(0, 0)

    // PRG ROM bank
    this.options.setWriteMemory(0x8000, 0xffff, (_adr, value) => {
      const bank = (value & 0x0f) << 2
      const namePage = (value >> 4) & 1
      this.applyBank(bank, namePage)
    })
  }

  public save(): object {
    return super.save({
      bank: this.bank,
      mirrorPage: this.mirrorPage,
    })
  }

  public load(saveData: any): void {
    super.load(saveData)
    this.applyBank(saveData.bank ?? 0, saveData.mirrorPage ?? 0)
  }

  private applyBank(bank: number, mirrorPage: number): void {
    this.bank = bank
    this.mirrorPage = mirrorPage
    for (let i = 0; i < 4; ++i)
      this.options.setPrgBank(i, bank + i)
    this.options.setMirrorMode(kMirrorTable[mirrorPage])
  }
}
