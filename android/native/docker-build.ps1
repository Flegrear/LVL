# Builds LVL's Android native parts (Node.js or FFmpeg) in the lvl-android-native Docker image.
#
#   pwsh android/native/docker-build.ps1 -What node -Arch x86_64
#   pwsh android/native/docker-build.ps1 -What ffmpeg -Arch arm64 -Jobs 4
#   pwsh android/native/docker-build.ps1 -BuildImage
#
# Node retains its shared build volume and canonical build/android-native/node/<abi> output.
# Each local FFmpeg attempt gets a new retained Docker volume and a separate output tree
# build/android-native-attempts/ffmpeg/<attempt>/ffmpeg/candidates/<abi>.
# No candidate is automatically copied into deployable build/android-native/ffmpeg/<abi>.
# Optional -SourceCache <directory> mounts verified-source archives read-only;
# -Offline requires that directory, and -Preflight requires -Offline. No automatic cleanup.
#
# The recipe runs from a copy made inside the container, with Windows line endings removed:
# bash reads a script while it runs, so editing the original during a build is then safe, and
# a checkout that turned LF into CRLF still works.
[CmdletBinding()]
param(
  [ValidateSet("node", "ffmpeg")] [string] $What = "node",
  [ValidateSet("x86_64", "arm64")] [string] $Arch = "x86_64",
  [ValidateRange(1, 64)] [int] $Jobs = 8,
  [string] $Image = "lvl-android-native:r28c",
  [switch] $BuildImage,
  [string] $SourceCache,
  [switch] $Offline,
  [switch] $Preflight
)
$ErrorActionPreference = "Stop"
$native = $PSScriptRoot
$root = (Resolve-Path (Join-Path $native "..\..")).Path

if ($BuildImage) {
  docker build -t $Image $native
  exit $LASTEXITCODE
}

# Match the selected recipe's default and reject invalid FFmpeg parallelism
# before creating output directories or invoking Docker.
if ($What -eq "ffmpeg") {
  if (-not $PSBoundParameters.ContainsKey("Jobs")) { $Jobs = 4 }
  if ($Jobs -gt 4) { throw "FFmpeg builds require Jobs between 1 and 4" }
  if ($Preflight -and -not $Offline) { throw "FFmpeg preflight requires -Offline" }
  if ($Offline -and -not $SourceCache) { throw "Fresh offline FFmpeg attempts require -SourceCache" }
  $cache = $null
  if ($SourceCache) {
    $cacheItem = Get-Item -LiteralPath $SourceCache -ErrorAction Stop
    if (-not $cacheItem.PSIsContainer -or ($cacheItem.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
      throw "SourceCache must be an ordinary directory"
    }
    $cache = $cacheItem.FullName
  }
  # GUID isolates both namespaces, including concurrent calls and failed attempts.
  # Never use -Force on the attempt leaf, reuse a prior leaf, or remove old outputs.
  $attempt = [Guid]::NewGuid().ToString("N")
  $attempts = Join-Path $root "build\android-native-attempts\ffmpeg"
  New-Item -ItemType Directory -Path $attempts -Force | Out-Null
  $out = Join-Path $attempts $attempt
  if (Test-Path -LiteralPath $out) { throw "FFmpeg attempt output already exists: $out" }
  New-Item -ItemType Directory -Path $out -ErrorAction Stop | Out-Null
  $volume = "lvl-android-native-ffmpeg-$Arch-$attempt"
  $name = "lvl-android-ffmpeg-$Arch-$attempt"
  $inner = "tr -d '\r' < /scripts/build-ffmpeg.sh > /tmp/build.sh && exec bash /tmp/build.sh $Arch"
  $dockerArgs = @("run", "--rm", "--name", $name,
    "-v", "${volume}:/build", "-v", "${out}:/out", "-v", "${native}:/scripts:ro", "-e", "JOBS=$Jobs")
  if ($cache) { $dockerArgs += @("-v", "${cache}:/source-cache:ro") }
  if ($Offline) { $dockerArgs += @("-e", "LVL_FFMPEG_OFFLINE=1") }
  if ($Preflight) { $dockerArgs += @("-e", "LVL_FFMPEG_PREFLIGHT=1") }
  Write-Host "FFmpeg attempt $attempt; retained volume $volume; output $out"
  docker @dockerArgs $Image bash -c $inner
  exit $LASTEXITCODE
}
if ($SourceCache -or $Offline -or $Preflight) { throw "SourceCache, Offline and Preflight are FFmpeg-only" }
$out = Join-Path $root "build\android-native"
New-Item -ItemType Directory -Path $out -Force | Out-Null
$name = "lvl-android-$What-$Arch"
$inner = "tr -d '\r' < /scripts/build-$What.sh > /tmp/build.sh && exec bash /tmp/build.sh $Arch"
docker run --rm --name $name `
  -v "lvl-android-native-build:/build" `
  -v "${out}:/out" `
  -v "${native}:/scripts:ro" `
  -e "JOBS=$Jobs" `
  $Image bash -c $inner
exit $LASTEXITCODE
