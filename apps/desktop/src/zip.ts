import { crc32, deflateRawSync } from 'node:zlib';

export interface ZipFile {
  name: string;
  data: Buffer;
}

const LOCAL = 0x04034b50;
const CENTRAL = 0x02014b50;
const END = 0x06054b50;
/** 解压要的版本 2.0（deflate）；文件名是 UTF-8（第 11 位）。 */
const VERSION = 20;
const UTF8 = 0x0800;
const DEFLATE = 8;

/**
 * 打一个普通的 zip（诊断包用，P6-06）：几个文本文件，不加密、不分卷、不到 4 GB，所以不为它加依赖。
 * 格式见 PKWARE APPNOTE 4.3.7（本地头）、4.3.12（中央目录）、4.3.16（结尾）。
 */
export function zip(files: readonly ZipFile[], at: Date): Buffer {
  const time = (at.getHours() << 11) | (at.getMinutes() << 5) | (at.getSeconds() >> 1);
  const day = ((at.getFullYear() - 1980) << 9) | ((at.getMonth() + 1) << 5) | at.getDate();
  const bodies: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const { name, data } of files) {
    const path = Buffer.from(name, 'utf8');
    const packed = deflateRawSync(data);
    // 本地头和中央目录里一样的那一段：版本到文件名长度、额外字段长度
    const shared = Buffer.alloc(26);
    [VERSION, UTF8, DEFLATE, time, day].forEach((value, i) => shared.writeUInt16LE(value, i * 2));
    [crc32(data), packed.length, data.length].forEach((value, i) => shared.writeUInt32LE(value, 10 + i * 4));
    shared.writeUInt16LE(path.length, 22);

    bodies.push(uint32(LOCAL), shared, path, packed);
    const rest = Buffer.alloc(14);
    rest.writeUInt32LE(offset, 10);
    directory.push(uint32(CENTRAL), uint16(VERSION), shared, rest, path);
    offset += 4 + shared.length + path.length + packed.length;
  }
  const central = Buffer.concat(directory);
  const end = Buffer.alloc(18);
  end.writeUInt16LE(files.length, 4);
  end.writeUInt16LE(files.length, 6);
  end.writeUInt32LE(central.length, 8);
  end.writeUInt32LE(offset, 12);
  return Buffer.concat([...bodies, central, uint32(END), end]);
}

function uint16(value: number): Buffer {
  const buffer = Buffer.alloc(2);
  buffer.writeUInt16LE(value);
  return buffer;
}

function uint32(value: number): Buffer {
  const buffer = Buffer.alloc(4);
  buffer.writeUInt32LE(value);
  return buffer;
}
