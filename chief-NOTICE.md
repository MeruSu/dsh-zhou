# NOTICE

`dsh-chief-bus` is a derivative work.

The code under `lib/` is adapted from **dsh-session-bus 1.0.0**
(https://github.com/donyue7/dsh-session-bus), authored by **donyue7** and
released under the **MIT** license. The upstream `lib/` modules (`bus.js`,
`config.js`, `coordination.js`, `envelope.js`, `leases.js`, `prompt.js`,
`resolve.js`, `toolkit.js`) are copied unchanged; `lib/tools.js` and
`lib/index.js` are modified only to rename five tools to `chief_*`, drop seven
unrelated tools, add `send_leader`, and gate tool visibility by agent preset.

The upstream MIT license text is reproduced verbatim in `LICENSE`.
