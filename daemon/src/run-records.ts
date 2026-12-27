// Records that are created once and then updated, one JSON file each (DRY-139).
//
// Its own module, knowing nothing about tickets or runs, because DRY-69 needs
// the same promise: of two copies of one request, one creates the record and the
// other reads it whole.
import * as fs from "node:fs";
import * as path from "node:path";

/** An id is a file name here, so it may not be a path. */
const ID = /^[0-9a-z][0-9a-z-]{0,99}$/;
const SUFFIX = ".json";

export class RecordStore<T> {
  private sequence = 0;

  constructor(private readonly dir: () => string) {}

  private file(id: string): string {
    if (!ID.test(id)) throw new Error("not a record id");
    return path.join(this.dir(), `${id}${SUFFIX}`);
  }

  private temporary(record: T): string {
    fs.mkdirSync(this.dir(), { recursive: true, mode: 0o700 });
    const tmp = path.join(this.dir(), `.${process.pid}.${++this.sequence}.tmp`);
    fs.writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
    return tmp;
  }

  /**
   * False when the id is taken. SYNCHRONOUS, and linked into place rather than
   * renamed: a link refuses an existing name, so there is no moment at which two
   * callers both believe they created it, or either reads half a record.
   * Throws when it cannot be written.
   */
  create(id: string, record: T): boolean {
    const file = this.file(id);
    const tmp = this.temporary(record);
    try {
      fs.linkSync(tmp, file);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw err;
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  }

  /**
   * Undefined only when there is no such record. One that is there and cannot be
   * read THROWS: to whoever asks, "never accepted" and "can't tell" differ.
   */
  read(id: string): T | undefined {
    let text: string;
    try {
      text = fs.readFileSync(this.file(id), "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw err;
    }
    const parsed = JSON.parse(text) as T;
    if (!parsed || typeof parsed !== "object") throw new Error("not a record");
    return parsed;
  }

  /** Replace a record. Written then renamed, so a reader never sees half. */
  write(id: string, record: T): void {
    const file = this.file(id);
    const tmp = this.temporary(record);
    try {
      fs.renameSync(tmp, file);
    } catch (err) {
      fs.rmSync(tmp, { force: true });
      throw err;
    }
  }

  remove(id: string): void {
    fs.rmSync(this.file(id), { force: true });
  }

  ids(): string[] {
    let entries: string[];
    try {
      entries = fs.readdirSync(this.dir());
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
    return entries
      .filter((name) => name.endsWith(SUFFIX) && ID.test(name.slice(0, -SUFFIX.length)))
      .map((name) => name.slice(0, -SUFFIX.length));
  }
}
