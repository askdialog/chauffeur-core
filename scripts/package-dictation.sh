#!/usr/bin/env bash
# Install beside chauffeurd. A single argument to the helper checks that all
# the symbols resolve without loading a model or starting an audio device.
set -euo pipefail
out=$1
profile=$2
case $(uname -s)-$(uname -m) in
  Darwin-arm64)
    build=osx-arm64-shared-no-tts
    suffix=dylib
    size=30081908
    digest=3cc8adbcccd438e6246c830ad27dff1bae7606fe83353a0af513b4c920dda824 ;;
  Linux-x86_64)
    build=linux-x64-shared-no-tts
    suffix=so
    size=41877951
    digest=cfcec5d93bf52bd3d4653fe766a6cf6018ca2986563a4245617b9353c1eb1327 ;;
  *) exit 0 ;;
esac
name=sherpa-onnx-v2.0.4-$build
temp=$(mktemp -d)
trap 'rm -rf "$temp"' EXIT
curl -fsSL --retry 3 --max-filesize "$size" "https://github.com/k2-fsa/sherpa-onnx/releases/download/v2.0.4/$name.tar.bz2" -o "$temp/archive"
python3 - "$temp" "$size" "$digest" "$suffix" "$name" <<'PY'
import hashlib, io, pathlib, sys, tarfile
root, size, digest, suffix, name = sys.argv[1:]
root = pathlib.Path(root)
data = (root / "archive").read_bytes()
if len(data) != int(size) or hashlib.sha256(data).hexdigest() != digest:
    sys.exit("Unexpected sherpa-onnx archive. Check the release before packaging.")
with tarfile.open(fileobj=io.BytesIO(data), mode="r:bz2") as archive:
    for lib in ("libsherpa-onnx-c-api", "libonnxruntime"):
        filename = f"{lib}.{suffix}"
        member = archive.getmember(f"{name}/lib/{filename}")
        if not member.isfile() or not 0 < member.size <= 64_000_000:
            sys.exit(f"Invalid library {filename}")
        (root / filename).write_bytes(archive.extractfile(member).read())
PY
cp "target/$profile/chauffeur-dictation" "$temp/"
"$temp/chauffeur-dictation" "$temp/libsherpa-onnx-c-api.$suffix"
for file in "$temp"/*."$suffix" "$temp/chauffeur-dictation"; do
  dest="$out/$(basename "$file")"
  install -m755 "$file" "$dest.new"
  mv -f "$dest.new" "$dest"
done
