export type ZipEntry = {
  data: Uint8Array;
  name: string;
};

export type StreamZipEntry = {
  name: string;
  open: () => Promise<Uint8Array | ReadableStream<Uint8Array>>;
};

const encoder = new TextEncoder();

const crcTables: Uint32Array[] = Array.from({ length: 8 }, () => new Uint32Array(256));
for (let value = 0; value < 256; value += 1) {
  let crc = value;
  for (let bit = 0; bit < 8; bit += 1) {
    crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
  }
  crcTables[0][value] = crc >>> 0;
}
for (let value = 0; value < 256; value += 1) {
  let crc = crcTables[0][value];
  for (let slice = 1; slice < 8; slice += 1) {
    crc = crcTables[0][crc & 0xff] ^ (crc >>> 8);
    crcTables[slice][value] = crc >>> 0;
  }
}

const [t0, t1, t2, t3, t4, t5, t6, t7] = crcTables;

const nativeCrc32: ((data: Uint8Array) => number) | null = (() => {
  const bun = (globalThis as { Bun?: { hash?: { crc32?: (data: Uint8Array) => number } } }).Bun;
  return typeof bun?.hash?.crc32 === "function" ? (data) => bun.hash!.crc32!(data) >>> 0 : null;
})();

type PackedEntry = {
  crc: number;
  data: Uint8Array;
  name: Uint8Array;
};

type CentralRecord = {
  crc: number;
  flags: number;
  localOffset: number;
  name: Uint8Array;
  size: number;
};

type DosDateTime = { day: number; time: number };

function currentDosDateTime(): DosDateTime {
  const date = new Date();
  return {
    day: ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2),
  };
}

export function zip(entries: ZipEntry[]): Uint8Array {
  const date = currentDosDateTime();
  const files: PackedEntry[] = entries.map((entry) => ({
    crc: crc32(entry.data),
    data: entry.data,
    name: encoder.encode(entry.name),
  }));
  let localSize = 0;
  let centralSize = 0;
  for (const file of files) {
    localSize += 30 + file.name.length + file.data.length;
    centralSize += 46 + file.name.length;
  }
  const result = new Uint8Array(localSize + centralSize + 22);
  const view = new DataView(result.buffer);
  let offset = 0;
  const centralOffsets: number[] = [];

  for (const file of files) {
    centralOffsets.push(offset);
    offset = writeLocal(view, result, offset, file, date);
  }

  const centralStart = offset;
  for (let index = 0; index < files.length; index += 1) {
    const file = files[index];
    offset = writeCentral(
      view,
      result,
      offset,
      { crc: file.crc, flags: 0x0800, localOffset: centralOffsets[index], name: file.name, size: file.data.length },
      date,
    );
  }

  writeEnd(view, offset, files.length, centralSize, centralStart);
  return result;
}

/**
 * Stream a store-mode ZIP archive using data descriptors (general purpose flag
 * bit 3), keeping peak memory bounded while prefetching up to `concurrency`
 * entries ahead so multi-file carousels download in parallel while streaming.
 */
export function zipStream(entries: readonly StreamZipEntry[], concurrency = 4): ReadableStream<Uint8Array> {
  const date = currentDosDateTime();
  const records: CentralRecord[] = [];
  const prefetchLimit = Math.max(1, concurrency);
  const prefetched = new Map<number, Promise<Uint8Array | ReadableStream<Uint8Array>>>();
  let nextPrefetch = 0;
  let offset = 0;
  let index = 0;
  let activeReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let activeName: Uint8Array | null = null;
  let activeLocalOffset = 0;
  let activeCrc = 0xffffffff;
  let activeSize = 0;
  let finalized = false;

  const schedulePrefetch = () => {
    while (nextPrefetch < entries.length && prefetched.size < prefetchLimit) {
      const slot = nextPrefetch;
      nextPrefetch += 1;
      const pending = entries[slot].open();
      // Prevent unhandled rejection if an earlier entry fails or the stream is cancelled.
      pending.catch(() => {});
      prefetched.set(slot, pending);
    }
  };

  const finishActive = (controller: ReadableStreamDefaultController<Uint8Array>): void => {
    const crc = (activeCrc ^ 0xffffffff) >>> 0;
    const descriptor = new Uint8Array(16);
    const view = new DataView(descriptor.buffer);
    view.setUint32(0, 0x08074b50, true);
    view.setUint32(4, crc, true);
    view.setUint32(8, activeSize, true);
    view.setUint32(12, activeSize, true);
    controller.enqueue(descriptor);
    offset += 16;
    records.push({
      crc,
      flags: 0x0808,
      localOffset: activeLocalOffset,
      name: activeName!,
      size: activeSize,
    });
    activeReader = null;
    activeName = null;
    activeCrc = 0xffffffff;
    activeSize = 0;
  };

  return new ReadableStream<Uint8Array>({
    start() {
      schedulePrefetch();
    },
    async pull(controller) {
      if (activeReader) {
        const chunk = await activeReader.read();
        if (chunk.done) {
          finishActive(controller);
          return;
        }
        const bytes = chunk.value;
        if (bytes.length > 0) {
          activeCrc = updateCrc32(activeCrc, bytes);
          activeSize += bytes.length;
          controller.enqueue(bytes);
          offset += bytes.length;
        }
        return;
      }

      if (index < entries.length) {
        const currentIndex = index;
        const entry = entries[currentIndex];
        index += 1;
        schedulePrefetch();
        const pending = prefetched.get(currentIndex) ?? entry.open();
        prefetched.delete(currentIndex);

        const name = encoder.encode(entry.name);
        const source = await pending;
        schedulePrefetch();
        if (source instanceof Uint8Array) {
          const crc = crc32(source);
          const localOffset = offset;
          const header = new Uint8Array(30 + name.length);
          writeLocalHeader(new DataView(header.buffer), header, 0, name, crc, source.length, 0x0800, date);
          controller.enqueue(header);
          offset += header.length;
          if (source.length > 0) {
            controller.enqueue(source);
            offset += source.length;
          }
          records.push({ crc, flags: 0x0800, localOffset, name, size: source.length });
          return;
        }
        activeLocalOffset = offset;
        activeName = name;
        activeCrc = 0xffffffff;
        activeSize = 0;
        activeReader = source.getReader();
        const header = new Uint8Array(30 + name.length);
        writeLocalHeader(new DataView(header.buffer), header, 0, name, 0, 0, 0x0808, date);
        controller.enqueue(header);
        offset += header.length;
        return;
      }

      if (!finalized) {
        finalized = true;
        let centralSize = 0;
        for (const record of records) {
          centralSize += 46 + record.name.length;
        }
        const tail = new Uint8Array(centralSize + 22);
        const view = new DataView(tail.buffer);
        let cursor = 0;
        for (const record of records) {
          cursor = writeCentral(view, tail, cursor, record, date);
        }
        writeEnd(view, cursor, records.length, centralSize, offset);
        controller.enqueue(tail);
        controller.close();
      }
    },
    async cancel() {
      if (activeReader) {
        await activeReader.cancel().catch(() => {});
        activeReader = null;
      }
      const leftover = [...prefetched.values()];
      prefetched.clear();
      await Promise.all(
        leftover.map(async (pending) => {
          const resolved = await pending.catch(() => null);
          if (resolved && !(resolved instanceof Uint8Array)) {
            await resolved.cancel().catch(() => {});
          }
        }),
      );
    },
  });
}

function writeLocalHeader(
  view: DataView,
  target: Uint8Array,
  offset: number,
  name: Uint8Array,
  crc: number,
  size: number,
  flags: number,
  date: DosDateTime,
): number {
  view.setUint32(offset, 0x04034b50, true);
  view.setUint16(offset + 4, 20, true);
  view.setUint16(offset + 6, flags, true);
  view.setUint16(offset + 8, 0, true);
  view.setUint16(offset + 10, date.time, true);
  view.setUint16(offset + 12, date.day, true);
  view.setUint32(offset + 14, crc, true);
  view.setUint32(offset + 18, size, true);
  view.setUint32(offset + 22, size, true);
  view.setUint16(offset + 26, name.length, true);
  view.setUint16(offset + 28, 0, true);
  target.set(name, offset + 30);
  return offset + 30 + name.length;
}

function writeLocal(
  view: DataView,
  target: Uint8Array,
  offset: number,
  file: PackedEntry,
  date: DosDateTime,
): number {
  const bodyOffset = writeLocalHeader(view, target, offset, file.name, file.crc, file.data.length, 0x0800, date);
  target.set(file.data, bodyOffset);
  return bodyOffset + file.data.length;
}

function writeCentral(
  view: DataView,
  target: Uint8Array,
  offset: number,
  record: CentralRecord,
  date: DosDateTime,
): number {
  view.setUint32(offset, 0x02014b50, true);
  view.setUint16(offset + 4, 20, true);
  view.setUint16(offset + 6, 20, true);
  view.setUint16(offset + 8, record.flags, true);
  view.setUint16(offset + 10, 0, true);
  view.setUint16(offset + 12, date.time, true);
  view.setUint16(offset + 14, date.day, true);
  view.setUint32(offset + 16, record.crc, true);
  view.setUint32(offset + 20, record.size, true);
  view.setUint32(offset + 24, record.size, true);
  view.setUint16(offset + 28, record.name.length, true);
  view.setUint16(offset + 30, 0, true);
  view.setUint16(offset + 32, 0, true);
  view.setUint16(offset + 34, 0, true);
  view.setUint16(offset + 36, 0, true);
  view.setUint32(offset + 38, 0, true);
  view.setUint32(offset + 42, record.localOffset, true);
  target.set(record.name, offset + 46);
  return offset + 46 + record.name.length;
}

function writeEnd(view: DataView, offset: number, count: number, centralSize: number, centralStart: number): void {
  view.setUint32(offset, 0x06054b50, true);
  view.setUint16(offset + 8, count, true);
  view.setUint16(offset + 10, count, true);
  view.setUint32(offset + 12, centralSize, true);
  view.setUint32(offset + 16, centralStart, true);
}

function updateCrc32(crc: number, data: Uint8Array): number {
  let index = 0;
  const length = data.length;
  const end8 = length - 7;
  for (; index < end8; index += 8) {
    const lo = (crc ^ (data[index] | (data[index + 1] << 8) | (data[index + 2] << 16) | (data[index + 3] << 24))) >>> 0;
    const hi = (data[index + 4] | (data[index + 5] << 8) | (data[index + 6] << 16) | (data[index + 7] << 24)) >>> 0;
    crc =
      t7[lo & 0xff] ^
      t6[(lo >>> 8) & 0xff] ^
      t5[(lo >>> 16) & 0xff] ^
      t4[lo >>> 24] ^
      t3[hi & 0xff] ^
      t2[(hi >>> 8) & 0xff] ^
      t1[(hi >>> 16) & 0xff] ^
      t0[hi >>> 24];
  }
  for (; index < length; index += 1) {
    crc = t0[(crc ^ data[index]) & 0xff] ^ (crc >>> 8);
  }
  return crc;
}

export function crc32(data: Uint8Array): number {
  if (nativeCrc32) {
    return nativeCrc32(data);
  }
  return (updateCrc32(0xffffffff, data) ^ 0xffffffff) >>> 0;
}
