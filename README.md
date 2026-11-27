[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![make.fun rank](https://make.fun/badge/png-squeeze-01-run-20261127/nemesisbug/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard)
[![make.fun reward](https://make.fun/badge/png-squeeze-01-run-20261127/nemesisbug/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

# png-squeeze — Squeeze screenshots into the smallest PNG

One program (`main.ts`, Node 22, stdlib only) that re-encodes a set of eight
1280×720 RGBA screenshots losslessly, in as few bytes as it can, inside one
60-second run. Practice-set score: **704,293** (baseline fixed-paeth: ~420,000).

## Practice-set results

Verified with the kit scorer (`program/scorer/score.ts`), all 8 instances
exact, `passed=1`, runtime 21.5 s of the 60 s budget:

| instance | theme | bytes | points |
|----------|-------|-------|--------|
| i001 | flat | 12,496 | 718 |
| i002 | rich | 51,450 | 710 |
| i003 | alpha | 108,156 | 665 |
| i004 | grey | 106,248 | 692 |
| i005 | flat | 16,552 | 742 |
| i006 | rich | 178,840 | 690 |
| i007 | alpha | 60,890 | 702 |
| i008 | grey | 24,900 | 714 |

The custom deflate wins on the rich i002 image; zlib level 9 wins elsewhere.
An exhaustive check over every form × filter × compressor combination
confirmed no better combination exists within this architecture.

## How it works

For each screenshot it:

1. **Decodes** the stored input PNG exactly — every channel, including the
   colour of fully transparent pixels.
2. **Picks the smallest exact colour form** — palette (≤256 colours, in
   count or luminance order), grey / grey+alpha (all pixels grey), RGB /
   RGBA, or a tRNS-keyed form when every non-opaque pixel is one
   transparent value.
3. **Screens per-row PNG filters** — every fixed filter, the
   minimum-signed-sum and fewest-distinct-pairs heuristics, and a
   brute-force per-row choice scored by real deflate cost — at zlib
   level 6, keeping the best two candidates.
4. **Writes the winner with the strongest deflate available**: zlib
   level 9 (default and filtered strategies) and a purpose-built
   optimal-parsing-style deflate — lazy matching over hash chains with
   per-block dynamic Huffman (fixed-Huffman fallback), written from the
   DEFLATE format alone — keeping whichever stream is smallest.

Output is a strict PNG: bit depth 8, not interlaced, only IHDR / PLTE /
tRNS / IDAT / IEND chunks, one zlib stream.

## Determinism

No clock, no randomness, no environment input: the same input bytes always
produce the same output bytes (verified byte-identical across runs). Work is
budgeted by fixed candidate lists, never by elapsed time.

## Run it

```sh
node main.ts
```

It reads `/input/<id>/image.png` and writes `/output/<id>/image.png`
(`MAKEFUN_INPUT_DIR` / `MAKEFUN_OUTPUT_DIR` override the paths, as the
make.fun harness does).
