> Historical Rust client at cec77ac. See [the current desktop guide](blood/README.md) for building, testing and using Mail.

# Performance pass, 22 December 2026

Machine: MacBook Pro, Apple M4 Pro, 48 GB, macOS 27.2.1, Rust 1.98.0, release
build (thin LTO, one codegen unit, as in `Cargo.toml`). Baseline: commit
`883dbed`, plus the benchmark (`376145b`) for the sync. Every figure comes from
the demo mailbox or from made-up mail on a test IMAP server inside the
benchmark. No real account was opened.

The figures are from a second agent's check, which built and measured both
versions again, unless marked "first pass".

## What was looked at

- **The sync every two minutes with an iCloud account.** It runs all day while
  the window is open, and nearly always finds nothing new.
- **Opening the window** and **moving with j and k**. Both were quick already, as
  were search and the lists on 10,000 messages (under 10 ms each, first pass).

## The benchmark

```bash
cargo test -p mail-core --release -- --ignored quiet_icloud_sync --nocapture
```

It syncs 1,500 messages from the test server, then times syncs that find
nothing new and counts the bytes. It has no network: a real sync also waits
for iCloud's answers. It runs from a clean clone.

## Before and after

Baseline, a copy of it to show the noise, and final, interleaved. Medians, with
the interquartile range after ±.

| | Baseline | Baseline again | Final |
|---|---|---|---|
| **One sync with nothing new**, 10 runs of 20 syncs | 12.90 ± 0.21 ms | 13.00 ± 0.32 ms | 1.69 ± 0.05 ms |
| read from iCloud (counted) | 556.3 KB | 556.3 KB | 0.8 KB |
| sent to iCloud (counted) | 7.7 KB | 7.7 KB | 0.1 KB |
| written to the database's log (counted) | 40.3 KB | 40.3 KB | 4.1 KB |
| **Whole benchmark**: a first sync and 22 more, 10 runs | 326 ± 3 ms | 331 ± 16 ms | 89 ± 3 ms |
| CPU time | 356 ± 4 ms | 361 ± 17 ms | 117 ± 2 ms |
| instructions | 7,007 ± 16 M | 7,011 ± 21 M | 1,714 ± 2 M |
| energy | 1,786 ± 52 mJ | 1,811 ± 34 mJ | 518 ± 8 mJ |
| peak memory | 8.3 ± 0.6 MB | 8.9 ± 0.8 MB | 8.1 ± 0.5 MB |
| **Demo window: open, draw, quit**, 5 runs | 410 ± 25 ms | 405 ± 3 ms | 422 ± 4 ms |
| **60 j and k presses**, opening included, 5 runs | 883 ± 20 ms | 901 ± 16 ms | 913 ± 14 ms |

The window's times are within the noise, but both passes had the final build
slightly slower: 10 and 12 ms on opening, 33 and 30 ms on the keys. The keys
again in 12 pairs, on a busier machine: 956 ± 53 ms before, 951 ± 61 ms after.
That run hit its time limit before opening was repeated. Instructions, CPU time,
energy and peak memory (about 370 MB) don't differ, and no window code changed.
Demo screenshots in dark, light and after keys are byte for byte the same.

## What changed

1. **An iCloud folder is read again only when it changed.** Each sync read the
   flags and headers of 90 days of mail in every folder. The client now keeps
   the last listing and compares each folder's message count, UIDNEXT and
   HIGHESTMODSEQ. In a folder that changed it asks for the headers of new
   copies only. A new UIDVALIDITY, another first day, or an answer with
   something missing, makes it read again. Cost: the last listing stays in
   memory, and more code to look after.
2. **Labels are written only when they changed.** Each sync deleted and wrote
   the labels of every stored message. The store now compares first, inside a
   transaction that takes the write lock at once. Cost: one small read per
   message.

Tests cover each shortcut and the cases where it must not be taken, and fail
when a rule is taken out of the code. In 4,740 comparisons after random changes
to a test mailbox, the kept listing matched a new client's every time.

## Without HIGHESTMODSEQ

A server that doesn't give it is asked for all flags each time: 61.8 KB read
and 7.3 KB sent per quiet sync, still far below the baseline. If iCloud gave it
but didn't raise it for a flag, a message read on the phone would stay unread
here until its folder changed, the UTC day did, or Mail was opened again.

## Left for later

- `CHANGEDSINCE` would fetch only the flags that changed in a folder. Worth it
  for folders with many thousands of messages.
- While a sync checks labels it wakes the window once per message.
- The web version loads Inter as an 880 KB TTF. A WOFF2 would be smaller.

## Not measured

- Real iCloud and Gmail: speed over the network, and whether iCloud gives
  HIGHESTMODSEQ and raises it for every flag, as the standard asks.
- Idle energy, HTML mail in the WebKit view, and the web version.
