#!/bin/zsh
# Everything from the game to the title: see README.md. OUT holds what is baked and the title.
set -e
: ${LONGWAY:?the game} ${OUT:?where to}
mkdir -p $OUT
here=${0:A:h} ps3=${0:A:h}/../../ps3 vita=${0:A:h}/../../vita
export LONGWAY OUT
py=(uv run -q --python 3.12 --with numpy --with Pillow --with embreex --with scipy --with meshoptimizer python)
case $1 in
bake)
  cd $here/bake
  export PORT=${PORT:-4191} BAKE=1
  ./serve.sh > $OUT/serve.log 2>&1 &
  server=$!
  trap "kill $server" EXIT
  until curl -s -o /dev/null localhost:$PORT/bake.html; do sleep .5; done
  node ground.mjs $OUT/ground & one=$!; node ranges.mjs $OUT/ranges; wait $one
  node stuff.mjs $OUT/stuff atlas
  node stuff.mjs $OUT/stuff & one=$!; node water.mjs $OUT/water; wait $one
  node sky.mjs $OUT/sky; node around.mjs $OUT/around; node built.mjs $OUT/built; node car.mjs $OUT/car
  # The meter reads the game as it is, from a server that changes nothing.
  env -u BAKE PORT=$((PORT + 1)) ./serve.sh > $OUT/serve2.log 2>&1 & plain=$!
  trap "kill $server $plain" EXIT
  until curl -s -o /dev/null localhost:$((PORT + 1))/bake.html; do sleep .5; done
  PORT=$((PORT + 1)) node meter.mjs $OUT/meter.json
  cd $here/ps3
  for n in car cabin other flock; do $py car.py $OUT $n; done ;;
pack)
  cd $here/ps3
  title=$OUT/title/USRDIR
  mkdir -p $title $OUT/title/app
  node pack.mjs $LONGWAY $OUT $title; node ranges.mjs $OUT $title; node sky.mjs $OUT $title
  $py atlas.py $OUT $OUT/stuff
  node stuff.mjs $LONGWAY $OUT $title; node around.mjs $OUT $title; node water.mjs $LONGWAY $OUT $title
  node built.mjs $LONGWAY $OUT $title $OUT/title/app
  $py cook.py $OUT $title $LONGWAY; $py sounds.py $LONGWAY $title ;;
program)
  cd $here/ps3
  bun build.mjs $LONGWAY $OUT/title/app
  python3 $ps3/tools/native.py --out $OUT/title/exe --app $OUT/title/app/app.js --appid LWAY00001 --title Longway ${@:2}
  cp $OUT/title/exe/EBOOT.BIN $OUT/title/USRDIR/
  python3 $ps3/tools/shaders.py $OUT/title/USRDIR/shaders $ps3/native/shaders shaders ;;
# The Vita's own, from the same baked pictures: smaller pieces, other levels, its order of numbers and texels.
vita-pack)
  cd $here/ps3
  export CONSOLE=vita OFF=3,8,9
  v=$OUT/vita
  mkdir -p $v/pack $v/app $v/card
  for n in car cabin other flock; do $py car.py $OUT $n & done; wait
  node pack.mjs $LONGWAY $OUT $v/pack & node stuff.mjs $LONGWAY $OUT $v/pack & node water.mjs $LONGWAY $OUT $v/pack & wait
  node ranges.mjs $OUT $v/pack; node sky.mjs $OUT $v/pack; node around.mjs $OUT $v/pack
  node built.mjs $LONGWAY $OUT $v/pack $v/app
  $py cook.py $OUT $v/pack $LONGWAY; $py sounds.py $LONGWAY $v/pack
  $py $vita/tools/scene.py $v/pack/scene.pak $v/pack/world.pak
  # In volumes: what the USB driver loses it has to send again.
  for f in $v/pack/{areas?,world,sounds}.pak; do split -b 8m -a 3 -d $f $v/card/${f:t}.; done
  cp $v/pack/{ranges,around,meter}.bin $v/card/ ;;
# With Pocket Devkit open on a Vita on USB: its own compiler has to make the programs, once.
vita-programs)
  cd $here
  folders=(vita/shaders $vita/areas/shaders ps3/shaders $ps3/native/shaders)
  env -u PLAYER bun $vita/tools/still.ts compiler $OUT/vita/compiler
  env -u PLAYER bun $vita/tools/still.ts boot $OUT/vita/compiler
  used=$(ls ps3/shaders vita/shaders | sed -n 's/\.[vf]\.cg$//p' | sort -u | tr '\n' ,)
  ONLY=${used}post,quad,average,blur bun $vita/tools/still.ts programs $OUT/vita/card/programs.bin $folders ;;
vita-program)
  cd $here/ps3
  v=$OUT/vita
  CONSOLE=vita bun build.mjs $LONGWAY $v/app
  $py $vita/../still/app/library.py --app $v/app/app.js --out $v/lib --vita
  PLAYER=areas bun $vita/tools/still.ts build $v/lib $v/play
  PLAYER=areas bun $vita/tools/still.ts boot $v/play
  WAIT=1200 PLAYER=areas bun $vita/tools/still.ts card $v/card
  PLAYER=areas bun $vita/tools/still.ts boot $v/play ;;
*) echo "make.sh bake | pack | program | vita-pack | vita-programs | vita-program"; exit 1 ;;
esac
