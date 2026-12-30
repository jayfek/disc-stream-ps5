#!/usr/bin/env bash
# Fetches and builds what turns every kind of audio file into plain sound: ./codecs.sh ps5|pc -> codecs/ps5 or codecs/pc
#   FFmpeg         every audio decoder it has          LGPL-2.1-or-later
#   libopenmpt     tracker modules (MOD, XM, S3M, IT)  BSD-3-Clause
#   libgme         game music (NSF, SPC, VGM, GBS)     LGPL-2.1-or-later
#   libsidplayfp   Commodore 64 (SID)                  GPL-2.0-or-later
#   TinySoundFont  MIDI                                MIT
#   TimGM6mb.sf2   the instruments for MIDI            GPL-2.0, by Tim Brechbill
# Needs clang, lld, make, cmake, nasm, pkg-config, git and curl.
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
which=${1:-}; [[ $which == ps5 || $which == pc ]] || { echo "ps5 or pc?"; exit 1; }
top=$PWD/codecs; out=$top/$which; src=$top/src; work=$top/work-$which; jobs=$(nproc)
[[ -f $out/done ]] && exit 0
rm -rf "$out" "$work"; mkdir -p "$src" "$out/lib" "$out/include" "$work"

# name, repository, tag, commit
fetch() {
  [[ -d $src/$1 ]] || git -c advice.detachedHead=false clone -q --depth 1 -b "$3" "$2" "$src/$1"
  [[ $(git -C "$src/$1" rev-parse HEAD) == "$4" ]] || { echo "$1 is not the expected version"; exit 1; }
  cp -r "$src/$1" "$work/$1"
}
file() { [[ -f $src/$1 ]] || curl -fsSL -o "$src/$1" "$2"; echo "$3  $src/$1" | sha256sum -c --quiet; }
fetch ffmpeg  https://github.com/FFmpeg/FFmpeg         n7.1.6           bfc1195a2bc9b3d88cd4d1fddfb23193a6ef08ee
fetch openmpt https://github.com/OpenMPT/openmpt       libopenmpt-0.8.9 5d605f5bd6944931fad9266947dad953017ed9b0
fetch gme     https://github.com/libgme/game-music-emu 0.6.6            e5088858f504c200a65b798fa9553dabff089458
file sid.tar.gz https://github.com/libsidplayfp/libsidplayfp/releases/download/v2.16.1/libsidplayfp-2.16.1.tar.gz ace0f73c2ef8645ab069ce1b298b10e31e36af7b5996109983b2b67ad60ff3ca
file tsf.h https://raw.githubusercontent.com/schellingb/TinySoundFont/a3621a19c6504885cd9583e6e26c35bc954fc8ec/tsf.h 70d55963c98f60ebb81518eaa1f25d46888d5180eb5f5289fd6b74ffc177d197
file tml.h https://raw.githubusercontent.com/schellingb/TinySoundFont/a3621a19c6504885cd9583e6e26c35bc954fc8ec/tml.h 93257db259e0efb2ea2037d7157841bec8cb4a2d7986286e43c8090705326546
file TimGM6mb.sf2 https://raw.githubusercontent.com/craffel/pretty-midi/0.2.10/pretty_midi/TimGM6mb.sf2 82475b91a76de15cb28a104707d3247ba932e228bada3f47bba63c6b31aaf7a1
cp "$src"/{tsf.h,tml.h,TimGM6mb.sf2} "$out/include/"

cross=(); host=()
if [[ $which == ps5 ]]; then
  bin=${PS5_PAYLOAD_SDK:?set PS5_PAYLOAD_SDK to the folder of the PS5 payload SDK}/bin
  cc=$bin/prospero-clang; cxx=$bin/prospero-clang++; ar=$bin/prospero-ar; ranlib=$bin/prospero-ranlib; arch="-march=znver2"
  cross=(--enable-cross-compile --target-os=freebsd --arch=x86_64 --cpu=znver2 --cc="$cc" --cxx="$cxx" --ar="$ar" --ranlib="$ranlib" --nm="$bin/prospero-nm" --strip="$bin/prospero-strip")
  host=(--host=x86_64-unknown-freebsd)
else cc=clang; cxx=clang++; ar=$(command -v ar); ranlib=$(command -v ranlib); arch=""; cross=(--cc=clang --cxx=clang++); fi
flags="$arch -O2 -fPIC -ffunction-sections -fdata-sections"

run() { local log=$work/$1.log; shift; "$@" > "$log" 2>&1 || { tail -40 "$log"; exit 1; }; }

echo "FFmpeg"
cd "$work/ffmpeg"
decoders=$(awk '/\/\* audio codecs \*\//{p=1} /\/\* subtitles \*\//{p=0} /external libraries/{p=0} p' libavcodec/allcodecs.c | grep -oE 'ff_[a-z0-9_]+_decoder' | sed 's/^ff_//; s/_decoder$//' | paste -sd,),speex,dvaudio,eightsvx_exp,eightsvx_fib,rka,s302m   # (the last ones stand elsewhere in FFmpeg's list)
# no network, and none of the formats that open other files
run ffmpeg-configure ./configure "${cross[@]}" --prefix="$out" --enable-static --disable-shared --enable-pic --disable-autodetect --disable-everything --disable-programs --disable-doc --disable-debug \
  --disable-avdevice --disable-avfilter --disable-swscale --disable-postproc --disable-network --disable-iconv --extra-cflags="$flags" \
  --enable-decoder="$decoders" --enable-parsers --enable-demuxers --enable-protocol=file \
  --disable-demuxer=concat,dash,hls,imf,image2,image2pipe,rtsp,rtp,sdp,sap,tee,ffmetadata,sbg
run ffmpeg make -j"$jobs" install

echo "libopenmpt"
cd "$work/openmpt"
CPPFLAGS="$flags" run openmpt make -j"$jobs" CONFIG=clang CC="$cc" CXX="$cxx" LD="$cxx" AR="$ar" STDCXX=c++20 STDC=c11 SHARED_LIB=0 STATIC_LIB=1 EXAMPLES=0 OPENMPT123=0 TEST=0 DYNLINK=0 \
  NO_ZLIB=1 NO_MPG123=1 NO_OGG=1 NO_VORBIS=1 NO_VORBISFILE=1 bin/libopenmpt.a
cp bin/libopenmpt.a "$out/lib/"; mkdir -p "$out/include/libopenmpt"; cp libopenmpt/libopenmpt*.h "$out/include/libopenmpt/"
cp include/miniz/miniz.h "$out/include/"   # (part of libopenmpt.a; sound.c unpacks VGZ with it)

echo "libgme"
cd "$work/gme"
sys=(); [[ $which == ps5 ]] && sys=(-DCMAKE_SYSTEM_NAME=FreeBSD -DCMAKE_SYSTEM_PROCESSOR=x86_64 -DCMAKE_TRY_COMPILE_TARGET_TYPE=STATIC_LIBRARY)
run gme-configure cmake -B o "${sys[@]}" -DCMAKE_C_COMPILER="$cc" -DCMAKE_CXX_COMPILER="$cxx" -DCMAKE_AR="$ar" -DCMAKE_RANLIB="$ranlib" -DCMAKE_BUILD_TYPE=Release -DCMAKE_C_FLAGS="$flags" -DCMAKE_CXX_FLAGS="$flags" \
  -DBUILD_SHARED_LIBS=OFF -DGME_BUILD_SHARED=OFF -DGME_BUILD_STATIC=ON -DGME_ZLIB=OFF -DGME_BUILD_TESTING=OFF -DGME_BUILD_EXAMPLES=OFF -DENABLE_UBSAN=OFF -DGME_ENABLE_UBSAN=OFF
run gme cmake --build o -j"$jobs"
cp "$(find o -name 'libgme*.a' | head -1)" "$out/lib/libgme.a"; mkdir -p "$out/include/gme"; cp gme/gme.h "$out/include/gme/"

echo "libsidplayfp"
cd "$work"; tar xf "$src/sid.tar.gz"; cd libsidplayfp-2.16.1
run sid-configure ./configure "${host[@]}" CC="$cc" CXX="$cxx" AR="$ar" RANLIB="$ranlib" CXXFLAGS="$flags" --prefix="$out" --disable-shared --enable-static --with-pic --without-gcrypt --without-exsid --without-usbsid --disable-hardsid
run sid make -j"$jobs" install
touch "$out/done"; rm -rf "$work"; ls -l "$out"/lib/*.a
