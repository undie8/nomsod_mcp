param(
  [string]$RelayId = "telegram-nomsod",
  [string]$RelayName = "Nomsod MCP Telegram",
  [string]$SecretKey = "TELEGRAM_NOMSOD_BOT_TOKEN",
  [string]$AccountEmail = "gunnctm@gmail.com"
)

$ErrorActionPreference = "Stop"
$repoRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot ".."))
$deployDir = Join-Path $env:LOCALAPPDATA "Nomsod MCP"
$env:NOMSOD_DEPLOY_DIR = $deployDir

$sec = Read-Host "Paste @nomsod_mcp_bot API token from @BotFather" -AsSecureString
$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
try {
  $tok = [Runtime.InteropServices.Marshal]::PtrToStringAuto($bstr).Trim()
} finally {
  [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
}

if (-not $tok) {
  throw "Token cannot be empty."
}

Write-Host "1/4 Storing encrypted secret '$SecretKey'..." -ForegroundColor Cyan
$tok | node (Join-Path $repoRoot "scripts\cluster-secret.mjs") set $SecretKey | Out-Null
if ($LASTEXITCODE -ne 0) {
  throw "Failed to save encrypted secret."
}

Write-Host "2/4 Detecting Telegram chat_id..." -ForegroundColor Cyan
$upd = Invoke-RestMethod -Uri "https://api.telegram.org/bot$tok/getUpdates" -TimeoutSec 15
$chatId = $null
if ($upd.ok -and $upd.result) {
  for ($i = $upd.result.Count - 1; $i -ge 0; $i--) {
    $cid = $upd.result[$i].message.chat.id
    if ($cid) { $chatId = [string]$cid; break }
  }
}
$tok = $null

if (-not $chatId) {
  $chatId = (Read-Host "Could not auto-detect chat_id (send /start to @nomsod_mcp_bot first, or enter chat_id manually)").Trim()
}
if (-not $chatId) {
  throw "chat_id is required."
}

$controlPort = 3221
$gwPort = 3219
$envPath = Join-Path $deployDir ".env"
if (Test-Path $envPath) {
  foreach ($line in Get-Content -LiteralPath $envPath) {
    if ($line -match '^NOMSOD_GATEWAY_PORT=(\d+)') { $gwPort = [int]$Matches[1] }
    if ($line -match '^NOMSOD_CONTROL_PORT=(\d+)') { $controlPort = [int]$Matches[1] }
  }
  if ($controlPort -eq 3221 -and $gwPort -ne 3219) { $controlPort = $gwPort + 2 }
}

$controlKey = (Get-Content -LiteralPath (Join-Path $deployDir "data\control.key") -Raw).Trim()
$headers = @{ "x-nomsod-control-key" = $controlKey }

Write-Host "3/4 Registering Nomsod Relay '$RelayId' (chatId=$chatId)..." -ForegroundColor Cyan
$saveBody = @{
  id          = $RelayId
  name        = $RelayName
  description = "แจ้งเตือนสรุปงานและ checkpoint จาก Nomsod MCP"
  provider    = "telegram"
  enabled     = $true
  events      = @("session.close", "session.checkpoint")
  config      = @{
    botToken = "`${$SecretKey}"
    chatId   = $chatId
  }
} | ConvertTo-Json -Depth 4

$saveRes = Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:$controlPort/relays/save" -Headers $headers -ContentType "application/json; charset=utf-8" -Body $saveBody -TimeoutSec 15
Write-Host ("    Saved: " + $saveRes.record.id + " (enabled=" + $saveRes.record.enabled + ")") -ForegroundColor Green

Write-Host "4/4 Sending live test notification to Telegram..." -ForegroundColor Cyan
$testBody = @{
  id           = $RelayId
  accountEmail = $AccountEmail
} | ConvertTo-Json -Compress

$testRes = Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:$controlPort/relays/test" -Headers $headers -ContentType "application/json; charset=utf-8" -Body $testBody -TimeoutSec 20
if ($testRes.ok) {
  Write-Host ("SUCCESS! Delivered to Telegram (messageId=" + $testRes.messageId + ").") -ForegroundColor Green
} else {
  Write-Warning ("Test delivery failed: " + $testRes.error)
}
