#!/usr/bin/env bash
# Builds disc-stream.elf. Linux or WSL, with clang and lld installed.
#   PS5_PAYLOAD_SDK=/opt/ps5-payload-sdk ./build.sh     the payload (github.com/ps5-payload-dev/sdk)
#   ./build.sh test                                     the same server for this PC: ./disc-stream-test
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
libs() { echo codecs/$1/lib/{libavformat,libavcodec,libswresample,libavutil,libopenmpt,libgme,libsidplayfp}.a; }
if [[ ${1:-} == test ]]; then
  ./codecs.sh pc
  work=$(mktemp -d); trap 'rm -r "$work"' EXIT
  san=(-g -O1 -fsanitize=address,undefined -DHOST_TEST)
  gcc -std=gnu11 -Wall -Wextra -Werror "${san[@]}" -c disc-stream.c -o "$work/a.o"
  g++ -std=c++17 -Wall -Wextra -Werror -Wno-deprecated-declarations "${san[@]}" -isystem codecs/pc/include -DSF2='"codecs/pc/include/TimGM6mb.sf2"' -c sound.cpp -o "$work/b.o"
  g++ "${san[@]}" "$work"/*.o $(libs pc) -lpthread -lm -o disc-stream-test
  exit
fi
sdk=${PS5_PAYLOAD_SDK:?set PS5_PAYLOAD_SDK to the folder of the PS5 payload SDK}
./codecs.sh ps5
work=$(mktemp -d); trap 'rm -r "$work"' EXIT
"$sdk/bin/prospero-clang" -std=gnu11 -O2 -Wall -Wextra -Werror -c disc-stream.c -o "$work/a.o"
"$sdk/bin/prospero-clang++" -std=c++17 -O2 -Wall -Wextra -Werror -Wno-deprecated-declarations -isystem codecs/ps5/include -DSF2='"codecs/ps5/include/TimGM6mb.sf2"' -c sound.cpp -o "$work/b.o"
"$sdk/bin/prospero-clang++" -Wl,--gc-sections "$work"/*.o $(libs ps5) -o disc-stream.elf \
  -lkernel_sys -lSceSystemService -lSceUserService -lSceAppInstUtil
"$sdk/bin/prospero-strip" --strip-debug disc-stream.elf
ls -l disc-stream.elf
