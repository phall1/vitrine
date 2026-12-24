#!/bin/sh
# wasm-ld rejects undefined imports unless told. Native tests must not see this flag.
exec wasm-ld "$@" --allow-undefined
