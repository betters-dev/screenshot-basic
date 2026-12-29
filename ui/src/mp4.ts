interface Sample {
  data: Uint8Array<ArrayBuffer>;
  timestamp: number; // microseconds
  isKey: boolean;
}

const MOVIE_TIMESCALE = 1000;
const MEDIA_TIMESCALE = 90_000;
const UNITY_MATRIX = [0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000];

function u16(value: number): number[] {
  return [(value >>> 8) & 0xff, value & 0xff];
}

function u32(...values: number[]): number[] {
  return values.flatMap((v) => [(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff]);
}

function ascii(text: string): number[] {
  return Array.from(text, (c) => c.charCodeAt(0));
}

/** A big-endian table: the entry count, then every value as 32 bits. */
function table(entryCount: number, values: readonly number[]): Uint8Array {
  const view = new DataView(new ArrayBuffer(4 + values.length * 4));
  view.setUint32(0, entryCount);
  values.forEach((value, i) => view.setUint32(4 + i * 4, value));
  return new Uint8Array(view.buffer);
}

function box(type: string, ...parts: ArrayLike<number>[]): Uint8Array<ArrayBuffer> {
  const size = parts.reduce((sum, part) => sum + part.length, 8);
  const out = new Uint8Array(size);
  out.set(u32(size));
  out.set(ascii(type), 4);
  let offset = 8;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function fullBox(type: string, flags: number, ...parts: ArrayLike<number>[]) {
  return box(type, u32(flags), ...parts);
}

/** Writes one H.264 track. The index goes before the frames, so a player can start before the download ends. */
export class Mp4Muxer {
  readonly filename = "video.mp4";
  private samples: Sample[] = [];
  private avcConfig: Uint8Array | null = null;

  constructor(private options: { width: number; height: number; fps: number }) {}

  addVideoChunk(chunk: EncodedVideoChunk, metadata?: EncodedVideoChunkMetadata) {
    const description = metadata?.decoderConfig?.description;
    if (description && !this.avcConfig) {
      this.avcConfig = ArrayBuffer.isView(description)
        ? new Uint8Array(description.buffer, description.byteOffset, description.byteLength).slice()
        : new Uint8Array(description).slice();
    }

    const data = new Uint8Array(chunk.byteLength);
    chunk.copyTo(data);
    this.samples.push({ data, timestamp: chunk.timestamp, isKey: chunk.type === "key" });
  }

  finalize(): Blob {
    const { samples, avcConfig } = this;
    const first = samples[0];
    if (!first || !avcConfig) throw new Error("The encoder produced no playable H.264 frame");

    // Rounded from the absolute time, so rounding errors do not add up.
    const times = samples.map((s) => Math.round(((s.timestamp - first.timestamp) * MEDIA_TIMESCALE) / 1_000_000));
    const lastDuration = Math.round(MEDIA_TIMESCALE / this.options.fps);
    const durations = times.map((time, i) => (times[i + 1] ?? time + lastDuration) - time);

    const ftyp = box("ftyp", ascii("isom"), u32(0x200), ascii("isomiso2avc1mp41"));
    // The size of moov does not depend on the offset it stores.
    const mdatOffset = ftyp.length + this.moov(samples, avcConfig, durations, 0).length;
    const moov = this.moov(samples, avcConfig, durations, mdatOffset + 8);

    const mdatSize = samples.reduce((sum, s) => sum + s.data.length, 8);
    const mdatHeader = new Uint8Array([...u32(mdatSize), ...ascii("mdat")]);

    return new Blob([ftyp, moov, mdatHeader, ...samples.map((s) => s.data)], { type: "video/mp4" });
  }

  private moov(samples: readonly Sample[], avcConfig: Uint8Array, durations: readonly number[], dataOffset: number) {
    const { width, height } = this.options;
    const mediaDuration = durations.reduce((sum, d) => sum + d, 0);
    const movieDuration = Math.round((mediaDuration * MOVIE_TIMESCALE) / MEDIA_TIMESCALE);
    const keyFrames = samples.flatMap((s, i) => (s.isKey ? [i + 1] : []));

    const avc1 = box(
      "avc1",
      [0, 0, 0, 0, 0, 0, ...u16(1)], // data reference index
      new Uint8Array(16),
      u16(width),
      u16(height),
      u32(0x480000, 0x480000, 0), // 72 dpi
      u16(1), // frames per sample
      new Uint8Array(32), // compressor name
      u16(24), // color depth
      u16(0xffff),
      box("avcC", avcConfig),
    );

    const stbl = box(
      "stbl",
      fullBox("stsd", 0, u32(1), avc1),
      fullBox("stts", 0, table(durations.length, durations.flatMap((d) => [1, d]))),
      fullBox("stss", 0, table(keyFrames.length, keyFrames)),
      fullBox("stsc", 0, table(1, [1, samples.length, 1])), // every sample is in one chunk
      fullBox("stsz", 0, u32(0), table(samples.length, samples.map((s) => s.data.length))),
      fullBox("stco", 0, table(1, [dataOffset])),
    );

    const minf = box(
      "minf",
      fullBox("vmhd", 1, new Uint8Array(8)),
      box("dinf", fullBox("dref", 0, u32(1), fullBox("url ", 1))),
      stbl,
    );

    const mdia = box(
      "mdia",
      fullBox("mdhd", 0, u32(0, 0, MEDIA_TIMESCALE, mediaDuration), u16(0x55c4), u16(0)), // language "und"
      fullBox("hdlr", 0, u32(0), ascii("vide"), u32(0, 0, 0), ascii("VideoHandler\0")),
      minf,
    );

    const tkhd = fullBox(
      "tkhd",
      3, // enabled, in movie
      u32(0, 0, 1, 0, movieDuration, 0, 0, 0, 0, ...UNITY_MATRIX, width * 0x10000, height * 0x10000),
    );

    const mvhd = fullBox(
      "mvhd",
      0,
      u32(0, 0, MOVIE_TIMESCALE, movieDuration, 0x10000), // normal speed
      u16(0x100), // full volume
      new Uint8Array(10),
      u32(...UNITY_MATRIX, 0, 0, 0, 0, 0, 0, 2), // next track id
    );

    return box("moov", mvhd, box("trak", tkhd, mdia));
  }
}
