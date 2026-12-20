/**
 * EMVCo / ASPI QRIS Dynamic Payload Utility
 *
 * Mendukung:
 * 1. Perhitungan checksum CRC16-CCITT (False: poly 0x1021, init 0xFFFF) sesuai standar QRIS Bank Indonesia.
 * 2. Parsing & serialisasi TLV (Tag-Length-Value) secara aman.
 * 3. Validasi string QRIS (format, Tag 00, Tag 53 IDR=360, Tag 58 ID, dan keaslian CRC16).
 * 4. Konversi QRIS Statis (Tag 01 = "11") menjadi QRIS Dinamis (Tag 01 = "12")
 *    dengan menyuntikkan nominal eksak pada Tag 54 (dan opsional nomor pesanan di Tag 62.01)
 *    serta menghitung ulang CRC16 pada Tag 63.
 *
 * CATATAN KEAMANAN & INTEGRITAS:
 * Konversi QRIS statis -> dinamis membuat e-wallet / m-banking otomatis mengisi
 * nominal yang tepat, namun TIDAK menggantikan webhook otomatis payment gateway.
 * Untuk verifikasi otomatis tanpa bukti transfer manual, gunakan integrasi resmi
 * Midtrans Core API via Supabase Edge Functions.
 */

export interface TLVTag {
  tag: string
  value: string
}

export interface QRISValidationResult {
  valid: boolean
  error?: string
  merchantName?: string
  merchantCity?: string
  pointOfInitiation?: string
  currency?: string
  amount?: string
  hasValidCrc?: boolean
}

/**
 * Hitung CRC16-CCITT (False): Polynomial 0x1021, Initial value 0xFFFF.
 * Mengembalikan string 4 digit heksadesimal huruf besar (contoh: "A1B2").
 */
export function calculateCRC16(payload: string): string {
  let crc = 0xffff
  for (let i = 0; i < payload.length; i++) {
    crc ^= payload.charCodeAt(i) << 8
    for (let j = 0; j < 8; j++) {
      if ((crc & 0x8000) !== 0) {
        crc = ((crc << 1) ^ 0x1021) & 0xffff
      } else {
        crc = (crc << 1) & 0xffff
      }
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, '0')
}

/**
 * Parse string TLV EMVCo menjadi array berurutan { tag, value }.
 */
export function parseTLV(payload: string): TLVTag[] {
  const tags: TLVTag[] = []
  let i = 0

  while (i < payload.length) {
    if (i + 4 > payload.length) {
      throw new Error('Format TLV QRIS tidak lengkap.')
    }
    const tag = payload.slice(i, i + 2)
    const lenStr = payload.slice(i + 2, i + 4)
    if (!/^\d{2}$/.test(lenStr)) {
      throw new Error(`Panjang nilai untuk tag "${tag}" tidak valid: "${lenStr}".`)
    }
    const length = parseInt(lenStr, 10)
    const valueStart = i + 4
    const valueEnd = valueStart + length

    if (valueEnd > payload.length) {
      throw new Error(`Nilai untuk tag "${tag}" terpotong (membutuhkan ${length} karakter).`)
    }

    const value = payload.slice(valueStart, valueEnd)
    tags.push({ tag, value })
    i = valueEnd
  }

  return tags
}

/**
 * Serialisasi array TLV kembali ke string EMVCo.
 */
export function serializeTLV(tags: TLVTag[]): string {
  return tags
    .map(({ tag, value }) => {
      const length = String(value.length).padStart(2, '0')
      return `${tag}${length}${value}`
    })
    .join('')
}

/**
 * Validasi string QRIS (format dasar, mata uang IDR, negara ID, dan checksum CRC16).
 */
export function validateQRISPayload(rawPayload: string): QRISValidationResult {
  const trimmed = rawPayload.trim()
  if (!trimmed) {
    return { valid: false, error: 'String QRIS kosong.' }
  }
  if (!trimmed.startsWith('000201')) {
    return {
      valid: false,
      error: 'String QRIS harus diawali dengan "000201" (Payload Format Indicator EMVCo).',
    }
  }

  let tags: TLVTag[]
  try {
    tags = parseTLV(trimmed)
  } catch (err) {
    return { valid: false, error: (err as Error).message }
  }

  const tagMap = new Map(tags.map((t) => [t.tag, t.value]))
  const crcTag = tagMap.get('63')

  if (!crcTag || crcTag.length !== 4) {
    return { valid: false, error: 'Tag checksum CRC (63) tidak ditemukan atau tidak valid.' }
  }

  const payloadWithoutCrcValue = trimmed.slice(0, trimmed.length - 4)
  const expectedCrc = calculateCRC16(payloadWithoutCrcValue)
  const hasValidCrc = expectedCrc === crcTag.toUpperCase()

  if (!hasValidCrc) {
    return {
      valid: false,
      hasValidCrc: false,
      error: `Checksum CRC16 tidak cocok (ditemukan ${crcTag.toUpperCase()}, seharusnya ${expectedCrc}). Pastikan seluruh string QRIS disalin utuh.`,
    }
  }

  const currency = tagMap.get('53')
  const country = tagMap.get('58')

  if (currency !== '360') {
    return { valid: false, error: 'Mata uang QRIS bukan IDR (kode 360).' }
  }
  if (country !== 'ID') {
    return { valid: false, error: 'Kode negara QRIS bukan ID (Indonesia).' }
  }

  return {
    valid: true,
    hasValidCrc: true,
    merchantName: tagMap.get('59'),
    merchantCity: tagMap.get('60'),
    pointOfInitiation: tagMap.get('01'),
    currency,
    amount: tagMap.get('54'),
  }
}

/**
 * Konversi string QRIS Statis menjadi QRIS Dinamis dengan nominal eksak (Rupiah bulat)
 * dan opsional nomor pesanan / bill number (sub-tag 01 dalam tag 62, maks 25 karakter alfanumerik).
 */
export function convertStaticToDynamicQRIS(
  staticPayload: string,
  amount: number,
  billNumber?: string
): string {
  const validation = validateQRISPayload(staticPayload)
  if (!validation.valid) {
    throw new Error(validation.error || 'String QRIS statis tidak valid.')
  }

  const roundedAmount = Math.round(amount)
  if (!Number.isFinite(roundedAmount) || roundedAmount <= 0) {
    throw new Error('Nominal transaksi QRIS harus lebih dari 0.')
  }

  // Ambil semua tag kecuali CRC (63)
  const sourceTags = parseTLV(staticPayload.trim()).filter((t) => t.tag !== '63')

  const resultTags: TLVTag[] = []
  let poiSet = false
  let amountSet = false
  let additionalDataSet = false
  const amountStr = String(roundedAmount)

  const sanitizedBill = billNumber
    ? billNumber.replace(/[^A-Za-z0-9-]/g, '').slice(0, 25)
    : undefined

  const buildAdditionalData = (existingValue?: string): string => {
    let subTags: TLVTag[] = []
    if (existingValue) {
      try {
        subTags = parseTLV(existingValue)
      } catch {
        subTags = []
      }
    }
    const filtered = subTags.filter((st) => st.tag !== '01')
    if (sanitizedBill) {
      filtered.unshift({ tag: '01', value: sanitizedBill })
    }
    return serializeTLV(filtered)
  }

  for (const t of sourceTags) {
    if (t.tag === '01') {
      // Point of Initiation Method: 12 = Dynamic QR
      resultTags.push({ tag: '01', value: '12' })
      poiSet = true
      continue
    }

    if (t.tag === '54') {
      resultTags.push({ tag: '54', value: amountStr })
      amountSet = true
      continue
    }

    if (t.tag === '62') {
      if (sanitizedBill) {
        resultTags.push({ tag: '62', value: buildAdditionalData(t.value) })
      } else {
        resultTags.push(t)
      }
      additionalDataSet = true
      continue
    }

    // Sisipkan Tag 54 tepat sebelum Tag 58 (Country Code) jika belum ada
    if (t.tag === '58' && !amountSet) {
      resultTags.push({ tag: '54', value: amountStr })
      amountSet = true
    }

    resultTags.push(t)
  }

  if (!poiSet) {
    // Sisipkan tepat setelah Tag 00
    const idx00 = resultTags.findIndex((t) => t.tag === '00')
    resultTags.splice(idx00 + 1, 0, { tag: '01', value: '12' })
  }

  if (!amountSet) {
    resultTags.push({ tag: '54', value: amountStr })
  }

  if (!additionalDataSet && sanitizedBill) {
    resultTags.push({ tag: '62', value: buildAdditionalData() })
  }

  // Pastikan tag 62 selalu berurutan sebelum CRC 63
  const bodyWithoutCrc = serializeTLV(resultTags) + '6304'
  const crc = calculateCRC16(bodyWithoutCrc)

  return bodyWithoutCrc + crc
}
