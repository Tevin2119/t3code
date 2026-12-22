# PolyMania workflow pack 1.0.0

This fork adapts the ten skill instructions in
[t3dotgg/tstack](https://github.com/t3dotgg/tstack/tree/b4260d887cf22bd26617cdf86847138577d46414/skills)
at commit `b4260d887cf22bd26617cdf86847138577d46414`. See LICENSE for the MIT terms and Theo Browne's copyright.
Each adaptation uses the original path `skills/<name>/SKILL.md`.
The adaptations are babysit-pr, catch-up, council, file-pr, full-send, full-stop,
leaving-pr-comments, modernize, sol-loop and takeover. PolyMania adds pr-sweep.

The fork uses T3 watches and board controls. It omits the upstream polling helper and launcher metadata.
Each skill carries its own limits so a harness can load one skill in isolation.
Sync includes this notice and LICENSE in each copy.

VERSION identifies the pack release. Update it and this notice together.
legacy.json lists SHA-256 fingerprints for the pinned source and the earlier nine-skill tree
at `1085050f3baed1ac724caa4a8166145fb2ac88af`. Each fingerprint covers the sorted paths,
file modes and file hashes, including helper files. The sync tool excludes the root marker.
