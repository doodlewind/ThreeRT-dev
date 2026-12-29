#!/bin/sh
# LONGWAY=<game> OUT=<bake output> ./serve.sh
cd "$(dirname "$0")" && exec "$LONGWAY/node_modules/.bin/vite" --config "$PWD/vite.config.js" "$LONGWAY"
