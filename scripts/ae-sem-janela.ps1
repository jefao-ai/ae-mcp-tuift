# Abre um After Effects sem interface (-noui) com o agente residente da ponte atendendo pedidos.
# Pega uma vaga da fila (C:\ae\fila.mjs) e solta quando o AE fecha.
# Uso:   powershell -File ae-sem-janela.ps1 [-id ae-headless] [-maxS 14400]
# Parar: crie o arquivo STOP em %TEMP%\mcp-aftereffects\runtime\instances\<id>\
param([string]$id = 'ae-headless', [int]$maxS = 14400)
$jsx = (Resolve-Path (Join-Path $PSScriptRoot "..\jsx\headless.jsx")).Path
$vaga = (& node C:\ae\fila.mjs vaga "headless-$id" | Select-Object -Last 1).Trim()
"vaga $vaga"
try {
  $env:AE_MCP_INSTANCE = $id
  $env:AE_MCP_HEADLESS_MAX_S = "$maxS"
  $ae = "C:\Program Files\Adobe\Adobe After Effects 2026\Support Files\AfterFX.exe"
  $p = Start-Process $ae -ArgumentList '-m', '-noui', '-r', $jsx -WindowStyle Hidden -PassThru
  "pid $($p.Id)"
  $p.WaitForExit()
  "fechou"
} finally { & node C:\ae\fila.mjs soltar $vaga | Out-Null }
