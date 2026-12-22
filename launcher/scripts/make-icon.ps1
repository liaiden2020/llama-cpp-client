# 由一张方形 PNG 生成 Windows 多尺寸 ICO（PNG 压缩条目，Vista 及以上支持）
# 用法：powershell -ExecutionPolicy Bypass -File scripts\make-icon.ps1 -Source build\icon-source.png -Target build\icon.ico

param(
  [string]$Source = "build\icon-source.png",
  [string]$Target = "build\icon.ico",
  [int[]]$Sizes = @(16, 24, 32, 48, 64, 128, 256)
)

Add-Type -AssemblyName System.Drawing

$sourcePath = (Resolve-Path -LiteralPath $Source).Path
$targetPath = [System.IO.Path]::GetFullPath((Join-Path (Get-Location) $Target))
$targetDir = [System.IO.Path]::GetDirectoryName($targetPath)
if (-not (Test-Path -LiteralPath $targetDir)) {
  New-Item -ItemType Directory -Force -Path $targetDir | Out-Null
}

$sourceImage = [System.Drawing.Image]::FromFile($sourcePath)
$frames = @()

foreach ($size in $Sizes) {
  $bitmap = New-Object System.Drawing.Bitmap $size, $size, ([System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
  $graphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
  $graphics.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
  $graphics.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
  $graphics.Clear([System.Drawing.Color]::Transparent)
  $graphics.DrawImage($sourceImage, 0, 0, $size, $size)
  $graphics.Dispose()

  $stream = New-Object System.IO.MemoryStream
  $bitmap.Save($stream, [System.Drawing.Imaging.ImageFormat]::Png)
  $bitmap.Dispose()
  $frames += , @{ Size = $size; Data = $stream.ToArray() }
  $stream.Dispose()
}

$sourceImage.Dispose()

$file = [System.IO.File]::Create($targetPath)
$writer = New-Object System.IO.BinaryWriter $file

# ICONDIR
$writer.Write([UInt16]0)
$writer.Write([UInt16]1)
$writer.Write([UInt16]$frames.Count)

$offset = 6 + 16 * $frames.Count
foreach ($frame in $frames) {
  $dimension = if ($frame.Size -ge 256) { 0 } else { $frame.Size }
  $writer.Write([Byte]$dimension)
  $writer.Write([Byte]$dimension)
  $writer.Write([Byte]0)
  $writer.Write([Byte]0)
  $writer.Write([UInt16]1)
  $writer.Write([UInt16]32)
  $writer.Write([UInt32]$frame.Data.Length)
  $writer.Write([UInt32]$offset)
  $offset += $frame.Data.Length
}

foreach ($frame in $frames) {
  $writer.Write($frame.Data)
}

$writer.Flush()
$writer.Dispose()
$file.Dispose()

$info = Get-Item -LiteralPath $targetPath
Write-Output ("ICON_OK {0} bytes {1} frames" -f $info.Length, $frames.Count)
