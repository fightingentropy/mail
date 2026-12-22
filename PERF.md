# Performance pass, 22 December 2026

Machine: MacBook Pro, Apple M4 Pro, 48 GB, macOS 27.2.1, Rust 1.98.0, release
build (thin LTO, one codegen unit, as in `Cargo.toml`). Baseline: commit
`883dbed`. Every figure comes from the demo mailbox or from made-up mail on a
test IMAP server inside the benchmark. No real account was opened.

## What was looked at

- **The sync every two minutes with an iCloud account.** It runs all day while
  the window is open, and nearly always finds nothing new.
- **Opening the window**, and **moving through the list with j and k**. Both were
  quick already.
- Search and the lists on 10,000 messages (`scale_timings`). In a rough run on
  a busy machine each took under 10 ms, so nothing was changed there.

## The benchmark

```bash
cargo test -p mail-core --release -- --ignored quiet_icloud_sync --nocapture
```

It syncs 1,500 messages from the test server, then times syncs that find
nothing new and counts the bytes. It has no network: a real sync also waits
for iCloud's answers.

## Before and after

Baseline and final were interleaved in one run with a second copy of the
baseline, which shows the noise. Medians, with the interquartile range after ±.

| | Baseline | Baseline again | Final |
|---|---|---|---|
| **One sync with nothing new**, 10 runs of 20 syncs | 13.16 ± 0.34 ms | 13.11 ± 0.24 ms | 1.74 ± 0.03 ms |
| read from iCloud (counted) | 556.3 KB | 556.3 KB | 0.8 KB |
| sent to iCloud (counted) | 7.7 KB | 7.7 KB | 0.1 KB |
| written to the database's log (counted) | 40.3 KB | 40.3 KB | 4.1 KB |
| **Whole benchmark**: a first sync and 22 more, 10 runs | | | |
| CPU time | 373 ± 10 ms | 387 ± 18 ms | 124 ± 5 ms |
| instructions | 7,040 ± 28 M | 7,036 ± 40 M | 1,713 ± 2 M |
| energy | 1,775 ± 27 mJ | 1,796 ± 30 mJ | 526 ± 13 mJ |
| peak memory | 9.0 ± 0.4 MB | 9.0 ± 0.3 MB | 8.5 ± 0.2 MB |
| **Demo window: open, draw, quit**, 5 runs | 391 ± 20 ms | 398 ± 12 ms | 401 ± 14 ms |
| **60 j and k presses**, opening included, 5 runs | 859 ± 12 ms | 912 ± 44 ms | 892 ± 13 ms |

The final build was paired with the baseline, and the copy with the baseline,
separately. The window's times are within the noise: 10 ms on opening, inside
the spread of the baseline's own runs, and 33 ms on the keys, where the
baseline differed from itself by 39 ms. So are its instructions, energy and
peak memory (about 370 MB). Demo screenshots in dark and light are byte for
byte the same. Other programs were busy before and after the run.

## What changed

1. **An iCloud folder is read again only when it changed.** Each sync read the
   flags and headers of 90 days of mail in every folder. The client now keeps
   the last listing and compares each folder's message count, UIDNEXT and
   HIGHESTMODSEQ. In a folder that changed it asks for the headers of new
   copies only. A server without HIGHESTMODSEQ is asked for all flags each
   time. A new UIDVALIDITY, or an answer with something missing, makes it read
   again. Cost: the last listing stays in memory, and more code to look after.
2. **Labels are written only when they changed.** Each sync deleted and wrote
   the labels of every stored message. The store now compares first, inside a
   transaction that takes the write lock at once. Cost: one small read per
   message.

Tests cover each shortcut and the cases where it must not be taken. Each was
seen to fail with its rule taken out of the code.

## Tried and dropped

- Asking every folder for its flags on every sync: 61.7 KB a sync, against 0.8
  KB when unchanged folders are skipped. Now only a changed folder gets this.

## Left for later

- `CHANGEDSINCE` would fetch only the flags that changed in a folder. Worth it
  for folders with many thousands of messages.
- While a sync checks labels it wakes the window once per message. One wake
  per batch would do.
- The web version loads Inter as an 880 KB TTF. A WOFF2 of the same font would
  be much smaller. It needs a font tool that isn't in the project.

## Not measured

- Real iCloud and Gmail: speed over the network, and whether iCloud gives
  HIGHESTMODSEQ when a folder is opened. Without it a sync reads every flag.
- Idle energy: this Mac's pointer was in use, and moving it over the window draws
  frames. A trace showed none once it had left.
- HTML mail in the WebKit view, and the web version.
