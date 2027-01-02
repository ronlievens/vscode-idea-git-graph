import { open, type FileHandle } from 'node:fs/promises';

export class PatchPager {
  private constructor(private readonly handle: FileHandle, readonly hunks: number[]) {}

  static async open(path: string) {
    const handle = await open(path, 'r');
    try {
      const hunks: number[] = [];
      const chunk = Buffer.allocUnsafe(1024 * 102);
      let offset = 0;
      let carry = '';
      let lineOffset = 0;
      while (true) {
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, offset);
        if (!bytesRead) break;
        const text = carry + chunk.toString('utf8', 0, bytesRead);
        let cursor = 0;
        let newline;
        while ((newline = text.indexOf('\n', cursor)) >= 0) {
          const line = text.slice(cursor, newline);
          if (line.startsWith('@@ ')) hunks.push(lineOffset);
          lineOffset += Buffer.byteLength(line, 'utf8') + 1;
          cursor = newline + 1;
        }
        carry = text.slice(cursor);
        if (carry) lineOffset += 0;
        offset += bytesRead;
      }
      return new PatchPager(handle, hunks);
    } catch (error) {
      await handle.close();
      throw error;
    }
  }

  async read(offset: number, length: number) {
    const buffer = Buffer.allocUnsafe(length);
    const { bytesRead } = await this.handle.read(buffer, 0, length, offset);
    return buffer.toString('utf8', 0, bytesRead);
  }

  async dispose() {
    await this.handle.close();
  }
}
