# png-squeeze-usopselaluhoki

[![make.fun bounty](https://img.shields.io/badge/make.fun-bounty-blue)](https://make.fun/bounty/png-squeeze-01-run-20261127)

Scanline-block adaptive PNG compressor for make.fun's
["Squeeze screenshots into the smallest PNG, 27 November 2026"](https://make.fun/bounty/png-squeeze-01-run-20261127)
bounty ($100 in USDC).

## How it works

- **Block-adaptive filtering (the core idea):** the image is cut into blocks of
  16 scanlines. One PNG filter is chosen per whole block: a few representative
  rows of the block (offsets 0, 5, 10, 15) are trial-filtered with each of the
  five filters and scored by the sum of |signed byte|; the lowest-cost filter
  wins the entire block. Flat UI bands, text rows and gradient bands each get
  the filter that suits them, while the search stays cheap — only 4 sampled
  rows per block are ever trial-filtered — and the work is fixed, so the
  output is deterministic and the 60 s wall is met by construction.
- **Colour-type reduction:** a palette (type 3, transparent entries first,
  then by luminance) when the image holds at most 256 colours; grey (type 0,
  with a tRNS key when the only transparency is one fully-transparent value)
  when R=G=B; RGB (type 2) when opaque; grey+alpha (type 4) and RGBA
  (type 6) otherwise.
- **zlib trials:** each candidate is weighed by real deflate streams at
  level 9 (default and filtered strategies) and the smallest whole file wins.
  A fixed-Paeth plan is also weighed for channel forms as a comparison.

## Run

```sh
node main.ts   # reads /input/<id>/image.png, writes /output/<id>/image.png
```

Node 22, built-ins only (`node:fs`, `node:path`, `node:zlib`), no
dependencies, no network, no clock reads — two runs produce identical bytes.

## License

MIT — see [LICENSE](LICENSE). SPDX-License-Identifier: MIT.
