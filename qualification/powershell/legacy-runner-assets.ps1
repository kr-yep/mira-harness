# Historical native-runner asset qualification; no model launch.
function Assert-RunnerManifest($Manifest,$Config) {
  if($Manifest.release -cne 'b11429' -or $Manifest.modelRepository -cne 'unsloth/Qwen3.8-27B-GGUF' -or
    $Manifest.modelRevision -cne '4ca720788d1e01f1bff70c033e0d0028fd02e502' -or $Manifest.assets.Count -ne 3) {throw 'runner-manifest-profile-mismatch'}
  foreach($expected in $Config.assets) {
    $matches=@($Manifest.assets | Where-Object { $_.name -ceq $expected.name })
    if($matches.Count -ne 1) {throw 'runner-manifest-assets-mismatch'}
    $asset=$matches[0]
    if($asset.kind -cne $expected.kind -or $asset.size -ne $expected.size -or $asset.sha256 -cne $expected.sha256 -or
      $asset.url -cne $expected.url -or [IO.Path]::GetFullPath($asset.path) -ine (Join-Path $Config.root $expected.name)) {throw 'runner-manifest-asset-mismatch'}
  }
}
function Assert-PinnedFile([string]$Path,[long]$Size,[string]$Sha256,$Config) {
  $full=Assert-PlainCachePath $Path $Config
  $file=Get-Item -LiteralPath $full
  if($file.PSIsContainer -or $file.Length -ne $Size -or (Get-FileHash -LiteralPath $full -Algorithm SHA256).Hash -ine $Sha256) {throw 'runner-file-digest-or-size-mismatch'}
}
function Assert-RunnerAssets($Config) {
  foreach($asset in $Config.assets) {Assert-PinnedFile (Join-Path $Config.root $asset.name) $asset.size $asset.sha256 $Config}
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $allowed=[Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
  foreach($asset in @($Config.assets | Where-Object {$_.kind -eq 'runtime'})) {
    $zip=[IO.Compression.ZipFile]::OpenRead((Join-Path $Config.root $asset.name))
    try {
      foreach($entry in $zip.Entries) {
        if($entry.FullName -notmatch '^[A-Za-z0-9_.-]+$') {throw 'runner-archive-path-denied'}
        if($entry.FullName -notmatch '\.(dll|exe)$') {continue}
        [void]$allowed.Add($entry.FullName)
        $target=Assert-PlainCachePath (Join-Path (Split-Path $Config.executable) $entry.FullName) $Config
        if((Get-Item -LiteralPath $target).Length -ne $entry.Length) {throw 'runner-extracted-size-mismatch'}
        $stream=$entry.Open();$hasher=[Security.Cryptography.SHA256]::Create()
        try {$hash=[Convert]::ToHexString($hasher.ComputeHash($stream))} finally {$stream.Dispose();$hasher.Dispose()}
        if((Get-FileHash -LiteralPath $target -Algorithm SHA256).Hash -ine $hash) {throw 'runner-extracted-digest-mismatch'}
      }
    } finally {$zip.Dispose()}
  }
  foreach($file in Get-ChildItem -LiteralPath (Split-Path $Config.executable) -File) {
    if($file.Extension -match '^\.(dll|exe)$' -and -not $allowed.Contains($file.Name)) {throw 'runner-unexpected-executable-or-library'}
  }
}
