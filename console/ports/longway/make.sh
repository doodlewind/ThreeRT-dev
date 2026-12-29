#!/bin/zsh
# Everything from the game to the title: see README.md. OUT holds what is baked and the title.
set -e
: ${LONGWAY:?the game} ${OUT:?where to}
mkdir -p $OUT
here=${0:A:h} ps3=${0:A:h}/../../ps3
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
*) echo "make.sh bake | pack | program"; exit 1 ;;
esac
