#!/bin/zsh
# all.sh: the seven places of the drive, looked at in every way. GAME and OUT as in the README; about four minutes.
set -u; cd ${0:h}; P=${PORT:-4555}; Q='quality=high&rolling&clean'; export OUT=${OUT:-$PWD/../../../out/any-game}; mkdir -p $OUT; OUT=${OUT:A}
typeset -A AT=(valley 's=1000&view=1' falls 's=12950&view=0' cabin 's=2715&view=2' forest 's=17712&view=1' coast 's=24286&view=0' tunnel 's=18850&view=2' lake 's=6949&view=1')
node serve.mjs $GAME $OUT/vite $P & S=$!; trap "kill $S" EXIT
until curl -s --noproxy '*' -o /dev/null http://localhost:$P/; do sleep .5; done
echo '== what each program computes'
for l in 'valley falls' 'cabin forest' 'coast tunnel' lake; do for n in ${=l}; do node record.mjs $P $n "$AT[$n]&$Q" 7 & J+=($!); done; wait $J; J=(); done
(cd flow && cargo build --release --quiet --target-dir $OUT/flow) || exit 1
for n in ${(k)AT}; do $OUT/flow/release/flow $OUT/rec/$n.json path > $OUT/out/$n.json & J+=($!); done; wait $J; J=()
for n in ${(ok)AT}; do node show.mjs $n 0; done
echo '== the eye moves, the colour stays'
for l in 'lake valley forest' 'falls cabin' 'coast tunnel'; do for n in ${=l}; do node move.mjs $P $n "$AT[$n]&$Q" & J+=($!); done; wait $J; J=(); done
node moved.mjs ${(ok)AT}
echo '== only time goes on (mean % / pixels over 3 % / over 10 %)'
for n in lake valley falls forest coast; do node still.mjs $P $n "$AT[$n]&$Q" & J+=($!); done; wait $J; J=()
echo '== what moves in the scene tree'
for n in lake tunnel cabin; do node tree.mjs $P $n "$AT[$n]&$Q" & J+=($!); done; wait $J
