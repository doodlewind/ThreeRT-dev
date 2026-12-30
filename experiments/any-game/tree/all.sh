#!/bin/zsh
# all.sh: the game's own scene tree without pictures, on this computer; and the recording a console gets. GAME and OUT as in the README.
set -eu; cd ${0:h}; export OUT=${OUT:-$PWD/../../../out/any-game}; mkdir -p $OUT/tree; OUT=${OUT:A}; T=$OUT/tree
b() { node build.mjs $1 $T/$2 ${3:-} >&2 }
echo '== the whole world in Node'; b node.js node.mjs; node $T/node.mjs
echo '== what it holds, and who asks for it'; ROOM=1e12 b parts.js parts.mjs; node --expose-gc $T/parts.mjs; ROOM=1e12 b make.js make.mjs; node $T/make.mjs
echo '== the recording: files, the worker, the simplifier'; b ps3/record.js record.mjs; node $T/record.mjs $OUT/ps3-data & node $T/record.mjs $OUT/near little; wait
(cd $OUT/ps3-data && shasum -a 256 *) > $OUT/ps3-data.sha256
export DATA=$OUT/near
for q in 0 1; do
  echo "== the console's script in Node, then compiled ahead of time (tsn); unmoved objects keep their matrix: $q"; D=$T/mac$q; mkdir -p $D
  QUICK=$q b ps3/app.js near$q.mjs near; node $T/near$q.mjs; bun ps3/make.ts $T/near$q.mjs $D/app.js
  (cd $D && TSN_NO_TELEMETRY=1 DO_NOT_TRACK=1 TSN_NO_TYPECHECK=1 tsn build app.js -o app 2>/dev/null); $D/app
done
echo '== what is held at the end'; b ps3/held.js held.mjs near; node --expose-gc $T/held.mjs | grep -A9 'held in'
echo '== one stretch of ground by its own worker'; PAGE=ps3/workerself.js b ps3/tile.js tile.mjs near; node $T/tile.mjs
