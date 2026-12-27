#!/bin/bash
cd "$(dirname "$0")"
if [ ! -x bin/crowncoins-ui ]; then
  arch -arm64 /usr/bin/swiftc -O ui.swift -o bin/crowncoins-ui -framework AppKit || /usr/bin/swiftc -O ui.swift -o bin/crowncoins-ui -framework AppKit
fi
exec ./bin/crowncoins-ui
