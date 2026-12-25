const maxOffer = 1 << 20
const decoder = new TextDecoder()

// Read the text of an OSC 52 request. Return undefined for a clipboard query,
// which never gets a reply. Unusable text clears an earlier offer, so the user
// cannot copy something older than expected.
export function offeredText(data: string, failed: (message: string) => void): string | undefined {
  const encoded = data.slice(data.indexOf(';') + 1)
  if (encoded === '?') return
  if (encoded.length > maxOffer) {
    failed('The terminal program offered too much text to copy.')
    return ''
  }
  try {
    const bytes = Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0))
    // Keep tabs and line breaks. Any other control character could end a later
    // bracketed paste early.
    return decoder.decode(bytes).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, '')
  } catch {
    return ''
  }
}
