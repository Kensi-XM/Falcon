#!/bin/bash
# Builds ready-to-install Falcon packages (no .NET needed on the target machine).
#
#   ./build/publish.sh                      all platforms: linux-x64, linux-arm64, win-x64
#   ./build/publish.sh linux-arm64          only one (Raspberry Pi 4/5, Orange Pi, other ARM boards)
#   VERSION=1.2.0 ./build/publish.sh        version in the file names (default: from git)
#
# Result in artifacts/:
#   falcon-<version>-linux-x64.tar.gz   ->  unpack, run  sudo ./install.sh      (docs/en/install-linux.md)
#   falcon-<version>-win-x64.zip        ->  unpack, run  .\install.ps1 as admin (docs/en/install-windows.md)
# Needs the .NET 10 SDK. On Windows use build\publish.ps1 instead.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
version=${VERSION:-$(git -C "$root" describe --tags --always 2>/dev/null || echo dev)}
version=${version#v}
rids=("$@")
[ ${#rids[@]} -eq 0 ] && rids=(linux-x64 linux-arm64 win-x64)

out="$root/artifacts"
mkdir -p "$out"

for rid in "${rids[@]}"; do
  name="falcon-$version-$rid"
  stage="$out/$name"
  echo "== $name"
  rm -rf "$stage"
  mkdir -p "$stage"

  # Numeric part only for the assembly version (git describe may say 1.2.0-3-gabc123).
  dotnet publish "$root/Falcon/Falcon.csproj" -c Release -r "$rid" --self-contained \
    -o "$stage/app" -p:DebugType=none -p:Version="$(echo "$version" | grep -oE '^[0-9]+(\.[0-9]+){0,3}' || echo 0.0.0)" \
    -p:InformationalVersion="$version" -nologo -v:q

  case "$rid" in
    win-*)
      cp "$root/deploy/windows/install.ps1" "$stage/"
      (cd "$out" && rm -f "$name.zip" && zip -qr "$name.zip" "$name")
      ;;
    *)
      cp "$root/deploy/linux/install.sh" "$root/deploy/linux/falcon" "$root/deploy/linux/falcon-cleanup.sh" "$root/deploy/setup-https.sh" "$stage/"
      chmod 755 "$stage/install.sh" "$stage/falcon" "$stage/falcon-cleanup.sh" "$stage/setup-https.sh" "$stage/app/Falcon"
      tar -czf "$out/$name.tar.gz" -C "$out" "$name"
      ;;
  esac
  rm -rf "$stage"
done

ls -lh "$out"
