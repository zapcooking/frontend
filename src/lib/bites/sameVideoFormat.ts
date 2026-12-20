/**
 * Can frames from one H.264 recording be decoded with the settings of another?
 *
 * Yes if their headers (`avcC`) agree on everything but the display notes at the
 * end of the SPS. Chrome labels colours differently in its first recording, and
 * that alone must not mean encoding the picture again.
 */
const bytesOf = (data: AllowSharedBufferSource) =>
  ArrayBuffer.isView(data)
    ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
    : new Uint8Array(data);

const WITH_CHROMA = new Set([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135]);

/** The SPS up to its display notes, as text, or null if it uses a feature we don't read. */
function decodingPart(sps: Uint8Array): string | null {
  // Drop the escape byte in 00 00 03.
  const raw = sps.filter((b, i) => !(b === 3 && i > 1 && !sps[i - 1] && !sps[i - 2]));
  let at = 8;
  const bit = () => {
    if (at >= raw.length * 8) throw new RangeError('cut short');
    return (raw[at >> 3] >> (7 - (at++ & 7))) & 1;
  };
  const bits = (n: number) => Array.from({ length: n }, bit).reduce((sum, b) => sum * 2 + b, 0);
  const golomb = () => {
    let zeros = 0;
    while (!bit()) zeros++;
    return 2 ** zeros - 1 + bits(zeros);
  };
  const profile = bits(8);
  const read = [profile, bits(8), bits(8), golomb()];
  if (WITH_CHROMA.has(profile)) {
    const chroma = golomb();
    read.push(chroma);
    if (chroma === 3) read.push(bit());
    read.push(golomb(), golomb(), bit());
    if (bit()) return null; // scaling lists
  }
  read.push(golomb());
  const order = golomb();
  read.push(order);
  if (order === 1) return null;
  if (order === 0) read.push(golomb());
  read.push(golomb(), bit(), golomb(), golomb());
  const framesOnly = bit();
  read.push(framesOnly);
  if (!framesOnly) read.push(bit());
  read.push(bit());
  const cropped = bit();
  read.push(cropped);
  if (cropped) read.push(golomb(), golomb(), golomb(), golomb());
  return read.join();
}

/** `avcC`: 5 bytes, a count of SPS, each with its length, then the same for PPS. */
function comparable(description: AllowSharedBufferSource): string | null {
  const bytes = bytesOf(description);
  const count = bytes[5] & 31;
  const parts = [String(bytes[4] & 3)];
  let at = 6;
  for (let i = 0; i < count; i++) {
    const end = at + 2 + (bytes[at] << 8) + bytes[at + 1];
    const part = decodingPart(bytes.subarray(at + 2, end));
    if (!part) return null;
    parts.push(part);
    at = end;
  }
  const pictures = bytes[at++];
  for (let i = 0; i < pictures; i++) {
    const end = at + 2 + (bytes[at] << 8) + bytes[at + 1];
    parts.push(String(bytes.subarray(at + 2, end)));
    at = end;
  }
  return parts.join('|');
}

export function sameVideoFormat(
  a: AllowSharedBufferSource | undefined,
  b: AllowSharedBufferSource | undefined
): boolean {
  if (!a || !b) return !a && !b;
  if (String(bytesOf(a)) === String(bytesOf(b))) return true;
  try {
    const first = comparable(a);
    return first !== null && first === comparable(b);
  } catch {
    return false;
  }
}
