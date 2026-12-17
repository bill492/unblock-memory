import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, statSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { openMemoryDatabase } from "../src/memory-database.js";
import { tempDir } from "./helpers/temp-dir.js";

test("opening another store preserves SQLite's POSIX shared lock across external opens", {
  skip: process.platform === "win32",
}, async t => {
  const path = join(await tempDir(t, "memory-lock-"), "shared.sqlite");
  // Probe SQLite's shared-byte range from another process. An in-process check
  // cannot detect a lock lost from under SQLite's shared inode bookkeeping.
  const check = () => assert.equal(execFileSync("python3", ["-c",
    `import fcntl, sys
with open(sys.argv[1], 'r+b') as f:
    try:
        fcntl.lockf(f, fcntl.LOCK_EX | fcntl.LOCK_NB, 510, 0x40000002)
        print('unlocked')
    except BlockingIOError:
        print('locked')`, path], { encoding: "utf8" }).trim(), "locked");
  const a = openMemoryDatabase(path);
  try {
    a.exec("CREATE TABLE probe(n); INSERT INTO probe VALUES (42)");
    const wal = statSync(path + "-wal").ino;
    check();
    chmodSync(path, 0o644);
    const b = openMemoryDatabase(path);
    try {
      assert.equal(statSync(path).mode & 0o777, 0o600);
      check();
      execFileSync(process.execPath, ["-e",
        "const d = new (require('node:sqlite').DatabaseSync)(process.argv[1]); d.exec('SELECT * FROM probe'); d.close()", path]);
      assert.equal(statSync(path + "-wal").ino, wal);
    } finally { b.close(); }
    check();
  } finally { a.close(); }
  const reopened = openMemoryDatabase(path);
  try { assert.equal(reopened.prepare("SELECT n FROM probe").get()?.n, 42); }
  finally { reopened.close(); }
});
