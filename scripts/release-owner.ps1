# Shared worktree ownership for local Windows/Android staging and release
# commands. Node child processes recognize the same exact owner token.
function Assert-LvlBuildPath([string]$Candidate, [string]$Root) {
    $full = [IO.Path]::GetFullPath($Candidate)
    $base = [IO.Path]::GetFullPath($Root).TrimEnd('\', '/')
    if (-not $full.StartsWith($base + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) {
        throw "Build output outside owned root: $full"
    }
    $cursor = $full
    while ($cursor) {
        $item = Get-Item -LiteralPath $cursor -Force -ErrorAction SilentlyContinue
        if ($item -and ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw "Build path traverses a reparse point: $cursor"
        }
        if ($item -and $cursor -ne $full -and -not $item.PSIsContainer) {
            throw "Build path ancestor is not a directory: $cursor"
        }
        $next = Split-Path -Parent $cursor
        if ($next -eq $cursor) { break }
        $cursor = $next
    }
    return $full
}

function Assert-LvlOrdinaryTree([string]$Directory) {
    foreach ($item in @(Get-ChildItem -LiteralPath $Directory -Force)) {
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
            throw "Refusing recursive cleanup containing a reparse point: $($item.FullName)"
        }
        if ($item.PSIsContainer) { Assert-LvlOrdinaryTree $item.FullName }
    }
}

function Enter-LvlReleaseOwner([string]$Root) {
    if ($env:LVL_RELEASE_BUILD_OWNER) { throw 'Nested PowerShell release builds are not admitted' }
    $lock = Assert-LvlBuildPath (Join-Path $Root 'build\lvl-release.lock') $Root
    New-Item -ItemType Directory -Path (Split-Path -Parent $lock) -Force | Out-Null
    $lock = Assert-LvlBuildPath $lock $Root
    $token = [Guid]::NewGuid().ToString()
    $stream = [IO.File]::Open($lock, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
    try {
        $bytes = [Text.Encoding]::ASCII.GetBytes($token)
        $stream.Write($bytes, 0, $bytes.Length)
        $stream.Flush($true)
    } finally { $stream.Dispose() }
    $env:LVL_RELEASE_BUILD_OWNER = $token
    return @{ root = $Root; lock = $lock; token = $token }
}

function Exit-LvlReleaseOwner($Owner) {
    try {
        $lock = Assert-LvlBuildPath $Owner.lock $Owner.root
        if ([IO.File]::ReadAllText($lock) -cne $Owner.token) { throw 'Release build owner changed; lock retained' }
        Remove-Item -LiteralPath $lock -Force
    } finally { Remove-Item Env:LVL_RELEASE_BUILD_OWNER -ErrorAction SilentlyContinue }
}
