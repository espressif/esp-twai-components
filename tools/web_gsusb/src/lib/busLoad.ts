import type { ParsedFrame } from "@/gsusb/parse"

/**
 * Approximate on-wire duration of a frame in µs. Classic CAN runs every bit at
 * the arbitration rate. An FD frame runs its header (SOF…BRS) at the
 * arbitration rate and, with BRS set, the payload + CRC at the data rate;
 * without BRS the whole frame stays at the arbitration rate. Stuffing is
 * approximated with fixed allowances.
 */
export function frameTimeUs(p: ParsedFrame, arbBps: number, dataBps: number): number {
  if (arbBps <= 0) return 0
  const dataLen = p.isRtr || p.isError ? 0 : p.dataText.length / 2
  if (!p.isFd) {
    // 47 bits of fixed overhead (SOF…IFS plus a stuffing allowance) for an
    // 11-bit ID. A 29-bit ID costs 20 more — SRR, IDE and the 18-bit
    // extension — the same delta the FD header model below uses; counting both
    // as 47 under-reported the load of extended-frame traffic.
    const overhead = (p.isExtended ? 67 : 47) + (dataLen > 0 ? 20 : 0)
    return ((overhead + dataLen * 8) / arbBps) * 1e6
  }
  const headerBits = p.isExtended ? 50 : 29
  const payloadBits = 26 + dataLen * 8 * 1.15
  if (!p.brs) return ((headerBits + payloadBits) / arbBps) * 1e6
  const dBps = dataBps > 0 ? dataBps : arbBps
  return (headerBits / arbBps) * 1e6 + (payloadBits / dBps) * 1e6
}
