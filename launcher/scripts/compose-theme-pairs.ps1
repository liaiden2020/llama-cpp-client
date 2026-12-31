# 深浅色并排对照图：把 round3b\light\<view>.png 与 round3b\dark\<view>.png 横向拼成一张，顶部加「亮 / 暗」标签条。
# 用法（在 launcher 目录）：pwsh -File scripts\compose-theme-pairs.ps1 -Root ..\qa-results\v4.7.0\ui-polish\round3b
param(
  [string]$Root = "",
  [string]$Views = "chat,agents,models,settings-general,settings-logs,settings-engine,popover-models,popover-thinking",
  [int]$TileWidth = 860
)
if (-not $Root) { $Root = Join-Path $PSScriptRoot "..\..\qa-results\v4.7.0\ui-polish\round3b" }
$Root = (Resolve-Path $Root).Path
Add-Type -AssemblyName System.Drawing
$outDir = Join-Path $Root "pairs"
if (-not (Test-Path $outDir)) { New-Item -ItemType Directory -Path $outDir | Out-Null }
$fonts = New-Object System.Drawing.Text.InstalledFontCollection
$fontFamily = if ($fonts.Families.Name -contains "Microsoft YaHei UI") { "Microsoft YaHei UI" } else { "Segoe UI" }
$labelFont = New-Object System.Drawing.Font($fontFamily, 15, [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
$barH = 40
$gap = 6
$list = $Views.Split(",") | ForEach-Object { $_.Trim() } | Where-Object { $_ }
foreach ($v in $list) {
  $lp = Join-Path $Root "light\$v.png"; $dp = Join-Path $Root "dark\$v.png"
  if (-not (Test-Path $lp) -or -not (Test-Path $dp)) { Write-Host "[pairs] skip $v (missing)"; continue }
  $li = [System.Drawing.Image]::FromFile($lp); $di = [System.Drawing.Image]::FromFile($dp)
  $th = [int][Math]::Round($TileWidth * $li.Height / $li.Width)
  $W = $TileWidth * 2 + $gap; $H = $barH + $th
  $bmp = New-Object System.Drawing.Bitmap($W, $H)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
  $g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit
  $g.Clear([System.Drawing.Color]::FromArgb(24, 26, 28))
  $lb = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(238, 242, 240))
  $db = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(182, 215, 205))
  $g.FillRectangle($lb, 0, 0, $TileWidth, $barH)
  $g.FillRectangle($db, $TileWidth + $gap, 0, $TileWidth, $barH)
  $inkLight = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(23, 32, 30))
  $inkDark = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(16, 22, 26))
  $g.DrawString("亮色 Light  ·  白瓷书桌", $labelFont, $inkLight, 14, 11)
  $g.DrawString("深色 Dark  ·  石墨夜读（推演稿）", $labelFont, $inkDark, ($TileWidth + $gap + 14), 11)
  $g.DrawImage($li, 0, $barH, $TileWidth, $th)
  $g.DrawImage($di, ($TileWidth + $gap), $barH, $TileWidth, $th)
  $out = Join-Path $outDir ("pair-$v.png")
  $bmp.Save($out, [System.Drawing.Imaging.ImageFormat]::Png)
  $g.Dispose(); $bmp.Dispose(); $li.Dispose(); $di.Dispose()
  Write-Host "[pairs] $out"
}
